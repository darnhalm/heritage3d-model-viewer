import { type Material, type MeshInstance, type RenderComponent } from 'playcanvas';

import type { Tile } from './tile-types';

const FADE_DURATION_SEC = 0.22;
// Skip cross-fade during massive jumps (e.g. map teleport / reset) to avoid GPU overdraw spikes.
const MAX_CONCURRENT_EXITING = 16;

const FADE_UNIFORMS_GLSL = `
uniform vec2 tileLodFade;
`;

const FADE_UNIFORMS_WGSL = `
uniform tileLodFade: vec2f;
`;

// Branchless 4x4 ordered Bayer screen-space dither (Cesium-style complementary cross-fade).
// tileLodFade.x = progress in [0..1], tileLodFade.y = +1 (fade in), -1 (fade out), 0 (opaque).
const FADE_TEST_GLSL = `
    if (tileLodFade.y != 0.0) {
        vec2 bayerCell = mod(floor(gl_FragCoord.xy), 4.0);
        vec2 bayerLo = mod(bayerCell, 2.0);
        vec2 bayerHi = floor(bayerCell * 0.5);
        float bayer = (
            (mod(bayerLo.x + bayerLo.y, 2.0) * 8.0 + bayerLo.y * 4.0) +
            (mod(bayerHi.x + bayerHi.y, 2.0) * 2.0 + bayerHi.y) + 0.5
        ) * 0.0625;
        if (tileLodFade.y > 0.0 ? (bayer >= tileLodFade.x) : (bayer < tileLodFade.x)) discard;
    }
`;

const FADE_TEST_WGSL = `
    if (uniform.tileLodFade.y != 0.0) {
        let bayerCell: vec2f = floor(pcPosition.xy) % vec2f(4.0);
        let bayerLo: vec2f = bayerCell % vec2f(2.0);
        let bayerHi: vec2f = floor(bayerCell * 0.5);
        let bayer: f32 = (
            (((bayerLo.x + bayerLo.y) % 2.0) * 8.0 + bayerLo.y * 4.0) +
            (((bayerHi.x + bayerHi.y) % 2.0) * 2.0 + bayerHi.y) + 0.5
        ) * 0.0625;
        if (select(bayer < uniform.tileLodFade.x, bayer >= uniform.tileLodFade.x, uniform.tileLodFade.y > 0.0)) { discard; }
    }
`;

const DEFAULT_CORE_GLSL = `
    #if LIT_NONE_SLICE_MODE == TILED
        const float textureBias = -1000.0;
    #else
        uniform float textureBias;
    #endif
    #include "litShaderArgsPS"
`;

const DEFAULT_CORE_WGSL = `
    #if LIT_NONE_SLICE_MODE == TILED
        var<private> textureBias: f32 = -1000.0;
    #else
        uniform textureBias: f32;
    #endif
    #include "litShaderArgsPS"
`;

type ChunkBackup = {
    glslCore?: string;
    glslStart?: string;
    wgslCore?: string;
    wgslStart?: string;
    refCount: number;
};

type FadeEntry = {
    progress: number;
    /** `+1`: finer child dissolving IN over opaque parent; `-1`: finer child dissolving OUT over opaque parent; `0`: opaque parent held behind dissolving children. */
    direction: 1 | -1 | 0;
    /** Keeps exiting tile entity enabled until the cross-fade finishes. */
    keepEnabled: boolean;
    materials: Material[];
    param: Float32Array;
};

const isAncestorOf = (ancestor: Tile, descendant: Tile): boolean => {
    let cur = descendant.parent;
    while (cur) {
        if (cur === ancestor) return true;
        cur = cur.parent;
    }
    return false;
};

const collectTileMaterials = (tile: Tile): { materials: Material[]; meshInstances: MeshInstance[] } => {
    const materials: Material[] = [];
    const meshInstances: MeshInstance[] = [];
    if (!tile.entity) return { materials, meshInstances };
    const seen = new Set<Material>();
    const renders = tile.entity.findComponents('render') as RenderComponent[];
    for (const render of renders) {
        for (const mi of render.meshInstances) {
            meshInstances.push(mi);
            const mat = mi.material;
            if (mat && !seen.has(mat)) {
                seen.add(mat);
                materials.push(mat);
            }
        }
    }
    return { materials, meshInstances };
};

/**
 * Cesium-style complementary 4x4 Bayer dithered LOD cross-fade for 3D Tiles.
 *
 * Patches only tiles currently mid-transition and restores their stock opaque shader
 * immediately once the transition finishes so mobile/VR GPUs keep hardware Early-Z.
 */
export class TileLodFade {
    private _enabled = false;

    private readonly entries = new Map<Tile, FadeEntry>();

    private readonly backups = new Map<Material, ChunkBackup>();

    private lastTickMs = 0;

    get enabled(): boolean {
        return this._enabled;
    }

    get hasActive(): boolean {
        return this.entries.size > 0;
    }

    setEnabled(enabled: boolean): boolean {
        if (this._enabled === enabled) return false;
        this._enabled = enabled;
        this.lastTickMs = 0;
        if (!enabled) {
            const hadAny = this.entries.size > 0;
            this.clear();
            return hadAny;
        }
        return false;
    }

    isFadingOut(tile: Tile): boolean {
        const entry = this.entries.get(tile);
        return !!entry && entry.keepEnabled;
    }

    /**
     * Start ordered-dither transitions for true ancestor↔descendant LOD swaps in `applySelection`.
     *
     * Key invariant (prevents flashing on Web & Z-occlusion on zoom-out):
     * - Coarser parent is ALWAYS 100% opaque behind finer children (depthBias places coarser
     *   parents slightly farther in Z, so zero blue-sky bleed and zero parent shader recompile).
     * - Refining (`parent → children`): parent stays held opaque while finer children Bayer-dither IN.
     * - Coarsening (`children → parent`): parent appears immediately opaque while finer children Bayer-dither OUT.
     * - Pure frustum-edge entries/exits (no parent↔child counterpart) never trigger `clear()` and never flash.
     *
     * @param exiting - Tiles leaving the active selection.
     * @param entering - Tiles entering the active selection.
     */
    onSelectionChanged(exiting: Tile[], entering: Tile[]) {
        if (!this._enabled) return;

        // Mass jump (initial load, teleport, reset): swap instantly to avoid overdraw spikes.
        if (exiting.length > MAX_CONCURRENT_EXITING || entering.length > MAX_CONCURRENT_EXITING * 3) {
            this.clear();
            return;
        }

        const validExiting = exiting.filter(t => !!t.entity);
        const validEntering = entering.filter(t => !!t.entity);

        // If a previously held/fading-out tile re-entered selection without a swap partner, restore it cleanly.
        if (!validExiting.length || !validEntering.length) {
            for (const tile of validEntering) {
                const prev = this.entries.get(tile);
                if (prev && prev.keepEnabled) {
                    if (prev.direction === -1) {
                        prev.direction = 1;
                        prev.keepEnabled = false;
                        prev.progress = Math.max(0, 1 - prev.progress);
                        prev.param[0] = prev.progress;
                        prev.param[1] = 1;
                        this.applyParamToTile(tile, prev.param);
                    } else {
                        this.removeTile(tile);
                    }
                }
            }
            return;
        }

        const holdOpaqueParents = new Set<Tile>();
        const fadeInChildren = new Set<Tile>();
        const fadeOutChildren = new Set<Tile>();

        // Pair only genuine ancestor↔descendant LOD swaps; ignore unrelated frustum-edge tiles.
        for (const enter of validEntering) {
            for (const exit of validExiting) {
                if (isAncestorOf(exit, enter)) {
                    // Refining: exit is coarser parent, enter is finer child.
                    holdOpaqueParents.add(exit);
                    fadeInChildren.add(enter);
                } else if (isAncestorOf(enter, exit)) {
                    // Coarsening: enter is coarser parent, exit is finer child.
                    fadeOutChildren.add(exit);
                }
            }
        }

        // Entering coarser parents must be immediately opaque (never left in an old fade state).
        for (const enter of validEntering) {
            if (!fadeInChildren.has(enter)) {
                const prev = this.entries.get(enter);
                if (prev) this.removeTile(enter);
            }
        }

        if (holdOpaqueParents.size === 0 && fadeInChildren.size === 0 && fadeOutChildren.size === 0) {
            return;
        }

        for (const parent of holdOpaqueParents) {
            const existing = this.entries.get(parent);
            if (existing && existing.materials.length > 0) {
                this.removeTile(parent);
            }
            this.entries.set(parent, {
                progress: 0,
                direction: 0,
                keepEnabled: true,
                materials: [],
                param: new Float32Array([1, 0])
            });
        }
        for (const child of fadeInChildren) {
            this.startFade(child, 1, false);
        }
        for (const child of fadeOutChildren) {
            this.startFade(child, -1, true);
        }
        if (this.lastTickMs === 0) {
            this.lastTickMs = performance.now();
        }
    }

    /**
     * Advance all active tile cross-fades.
     *
     * @returns `true` if any transition is active or finished this frame (needs render / visibility sync).
     */
    tick(): boolean {
        if (!this._enabled || this.entries.size === 0) {
            this.lastTickMs = 0;
            return false;
        }

        const now = performance.now();
        const dt = this.lastTickMs > 0 ? Math.min(0.05, Math.max(0.001, (now - this.lastTickMs) / 1000)) : 0.016;
        this.lastTickMs = now;
        const step = dt / FADE_DURATION_SEC;

        const finished: Tile[] = [];
        this.entries.forEach((entry, tile) => {
            entry.progress = Math.min(1, entry.progress + step);
            if (entry.direction !== 0) {
                entry.param[0] = entry.progress;
                entry.param[1] = entry.direction;
                this.applyParamToTile(tile, entry.param);
            }
            if (entry.progress >= 1) {
                finished.push(tile);
            }
        });

        for (const tile of finished) {
            this.removeTile(tile);
        }
        if (this.entries.size === 0) {
            this.lastTickMs = 0;
        }
        return true;
    }

    removeTile(tile: Tile) {
        const entry = this.entries.get(tile);
        if (!entry) return;
        this.entries.delete(tile);
        if (entry.materials.length > 0) {
            this.clearParamOnTile(tile);
            for (const mat of entry.materials) {
                this.releaseMaterial(mat);
            }
        }
    }

    clear() {
        const tiles = Array.from(this.entries.keys());
        for (const tile of tiles) {
            this.removeTile(tile);
        }
        this.lastTickMs = 0;
    }

    private startFade(tile: Tile, direction: 1 | -1, keepEnabled: boolean) {
        const existing = this.entries.get(tile);
        if (existing) {
            if (existing.materials.length === 0) {
                // Previously held opaque without dither shader — remove and re-init cleanly below.
                this.entries.delete(tile);
            } else {
                // Reversing mid-fade keeps continuity without popping.
                existing.keepEnabled = keepEnabled;
                if (existing.direction !== direction) {
                    existing.direction = direction;
                    existing.progress = Math.max(0, 1 - existing.progress);
                    existing.param[0] = existing.progress;
                    existing.param[1] = direction;
                    this.applyParamToTile(tile, existing.param);
                }
                return;
            }
        }

        const { materials, meshInstances } = collectTileMaterials(tile);
        if (!materials.length) return;

        for (const mat of materials) {
            this.retainMaterial(mat);
        }
        const param = new Float32Array([0, direction]);
        for (const mi of meshInstances) {
            mi.setParameter('tileLodFade', param);
        }
        this.entries.set(tile, {
            progress: 0,
            direction,
            keepEnabled,
            materials,
            param
        });
    }

    private applyParamToTile(tile: Tile, param: Float32Array) {
        if (!tile.entity) return;
        const renders = tile.entity.findComponents('render') as RenderComponent[];
        for (const render of renders) {
            for (const mi of render.meshInstances) {
                mi.setParameter('tileLodFade', param);
            }
        }
    }

    private clearParamOnTile(tile: Tile) {
        if (!tile.entity) return;
        const renders = tile.entity.findComponents('render') as RenderComponent[];
        for (const render of renders) {
            for (const mi of render.meshInstances) {
                mi.deleteParameter('tileLodFade');
            }
        }
    }

    private retainMaterial(material: Material) {
        const existing = this.backups.get(material);
        if (existing) {
            existing.refCount++;
            return;
        }

        const glsl = material.shaderChunks.glsl;
        const wgsl = material.shaderChunks.wgsl;
        const backup: ChunkBackup = {
            glslCore: glsl.get('litShaderCorePS'),
            glslStart: glsl.get('litUserMainStartPS'),
            wgslCore: wgsl.get('litShaderCorePS'),
            wgslStart: wgsl.get('litUserMainStartPS'),
            refCount: 1
        };
        this.backups.set(material, backup);

        glsl.set('litShaderCorePS', `${backup.glslCore ?? DEFAULT_CORE_GLSL}\n${FADE_UNIFORMS_GLSL}`);
        wgsl.set('litShaderCorePS', `${backup.wgslCore ?? DEFAULT_CORE_WGSL}\n${FADE_UNIFORMS_WGSL}`);
        glsl.set('litUserMainStartPS', `${backup.glslStart ?? ''}\n${FADE_TEST_GLSL}`);
        wgsl.set('litUserMainStartPS', `${backup.wgslStart ?? ''}\n${FADE_TEST_WGSL}`);
        material.setParameter('tileLodFade', [1, 0]);
        material.update();
    }

    private releaseMaterial(material: Material) {
        const backup = this.backups.get(material);
        if (!backup) return;
        backup.refCount--;
        if (backup.refCount > 0) return;

        this.backups.delete(material);
        const restore = (map: Map<string, string>, key: string, value?: string) => {
            if (value === undefined) map.delete(key);
            else map.set(key, value);
        };
        restore(material.shaderChunks.glsl, 'litShaderCorePS', backup.glslCore);
        restore(material.shaderChunks.glsl, 'litUserMainStartPS', backup.glslStart);
        restore(material.shaderChunks.wgsl, 'litShaderCorePS', backup.wgslCore);
        restore(material.shaderChunks.wgsl, 'litUserMainStartPS', backup.wgslStart);
        material.deleteParameter('tileLodFade');
        material.update();
    }
}
