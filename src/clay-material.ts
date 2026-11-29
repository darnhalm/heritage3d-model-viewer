import { StandardMaterial, type MeshInstance } from 'playcanvas';

/**
 * Build an independent neutral material for inspecting shape and illumination.
 * @param original - Source material whose culling and geometry-related settings are retained.
 * @returns Lit, texture-free material owned by the caller.
 */
export function createClayMaterial(original: StandardMaterial): StandardMaterial {
    const clay = original.clone();
    clay.name = `${original.name || 'Material'} (clay)`;
    const neutral = clay as StandardMaterial & Record<string, unknown>;
    [
        'diffuseMap', 'normalMap', 'metalnessMap', 'glossMap', 'emissiveMap',
        'opacityMap', 'occludeMap', 'aoMap', 'heightMap', 'clearCoatMap',
        'clearCoatGlossMap', 'clearCoatNormalMap', 'sheenMap', 'sheenGlossMap'
    ].forEach((property) => {
        neutral[property] = null;
    });
    ['diffuseVertexColor', 'emissiveVertexColor', 'specularVertexColor', 'metalnessVertexColor',
        'glossVertexColor', 'opacityVertexColor', 'aoVertexColor'].forEach((property) => {
        neutral[property] = false;
    });
    clay.useLighting = true;
    clay.useSkybox = true;
    clay.diffuse.set(0.82, 0.82, 0.82);
    clay.specular.set(0.18, 0.18, 0.18);
    clay.emissive.set(0, 0, 0);
    clay.useMetalness = true;
    clay.metalness = 0;
    clay.gloss = 0.35;
    clay.opacity = 1;
    clay.update();
    return clay;
}

/** Own neutral copies only while their streamed mesh instances remain loaded. */
export class StreamedClayMaterials {
    private originals = new Map<MeshInstance, StandardMaterial>();

    private copies = new Map<StandardMaterial, { material: StandardMaterial; uses: number }>();

    apply(mesh: MeshInstance) {
        if (this.originals.has(mesh) || !(mesh.material instanceof StandardMaterial)) return;
        const original = mesh.material;
        let copy = this.copies.get(original);
        if (!copy) {
            copy = { material: createClayMaterial(original), uses: 0 };
            this.copies.set(original, copy);
        }
        copy.uses++;
        this.originals.set(mesh, original);
        mesh.material = copy.material;
    }

    release(mesh: MeshInstance) {
        const original = this.originals.get(mesh);
        if (!original) return;
        mesh.material = original;
        this.originals.delete(mesh);
        const copy = this.copies.get(original);
        if (copy && --copy.uses === 0) {
            copy.material.destroy();
            this.copies.delete(original);
        }
    }

    clear() {
        [...this.originals.keys()].forEach(mesh => this.release(mesh));
    }
}
