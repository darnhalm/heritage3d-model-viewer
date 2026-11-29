import { StandardMaterial, type Material } from 'playcanvas';

type OriginalLighting = Pick<StandardMaterial,
    'useLighting' | 'useSkybox' | 'diffuse' | 'diffuseMap' | 'diffuseVertexColor' | 'diffuseVertexColorChannel' |
    'diffuseMapUv' | 'diffuseMapChannel' | 'diffuseMapTiling' | 'diffuseMapOffset' | 'diffuseMapRotation' | 'emissive' | 'emissiveIntensity' | 'emissiveMap' |
    'emissiveMapUv' | 'emissiveMapChannel' | 'emissiveMapTiling' | 'emissiveMapOffset' |
    'emissiveMapRotation' | 'emissiveVertexColor' | 'emissiveVertexColorChannel'>;

/** Reversible baked-colour display, including UV transforms, vertex colours and alpha. */
export class TileMaterialLighting {
    private readonly originals = new Map<StandardMaterial, OriginalLighting>();

    private mode: 'source' | 'lit' | 'unlit';

    constructor(unlit = false, lit = false) {
        this.mode = unlit ? 'unlit' : (lit ? 'lit' : 'source');
    }

    setUnlit(enabled: boolean) {
        this.setMode(enabled ? 'unlit' : 'source');
    }

    setMode(mode: 'source' | 'lit' | 'unlit') {
        if (mode === this.mode) return;
        this.mode = mode;
        this.originals.forEach((original, material) => {
            material.useLighting = original.useLighting;
            material.useSkybox = original.useSkybox;
            material.diffuse.copy(original.diffuse);
            material.diffuseMap = original.diffuseMap;
            material.diffuseVertexColor = original.diffuseVertexColor;
            material.diffuseVertexColorChannel = original.diffuseVertexColorChannel;
            material.diffuseMapUv = original.diffuseMapUv;
            material.diffuseMapChannel = original.diffuseMapChannel;
            material.diffuseMapTiling.copy(original.diffuseMapTiling);
            material.diffuseMapOffset.copy(original.diffuseMapOffset);
            material.diffuseMapRotation = original.diffuseMapRotation;
            material.emissive.copy(original.emissive);
            material.emissiveIntensity = original.emissiveIntensity;
            material.emissiveMap = original.emissiveMap;
            material.emissiveMapUv = original.emissiveMapUv;
            material.emissiveMapChannel = original.emissiveMapChannel;
            material.emissiveMapTiling.copy(original.emissiveMapTiling);
            material.emissiveMapOffset.copy(original.emissiveMapOffset);
            material.emissiveMapRotation = original.emissiveMapRotation;
            material.emissiveVertexColor = original.emissiveVertexColor;
            material.emissiveVertexColorChannel = original.emissiveVertexColorChannel;
            material.update();
        });
        this.originals.clear();
    }

    apply(material: Material) {
        if (this.mode === 'source' || !(material instanceof StandardMaterial) || this.originals.has(material) ||
            (this.mode === 'unlit' ? !material.useLighting : material.useLighting)) return;
        this.originals.set(material, {
            useLighting: material.useLighting,
            useSkybox: material.useSkybox,
            diffuse: material.diffuse.clone(),
            diffuseMap: material.diffuseMap,
            diffuseVertexColor: material.diffuseVertexColor,
            diffuseVertexColorChannel: material.diffuseVertexColorChannel,
            diffuseMapUv: material.diffuseMapUv,
            diffuseMapChannel: material.diffuseMapChannel,
            diffuseMapTiling: material.diffuseMapTiling.clone(),
            diffuseMapOffset: material.diffuseMapOffset.clone(),
            diffuseMapRotation: material.diffuseMapRotation,
            emissive: material.emissive.clone(),
            emissiveIntensity: material.emissiveIntensity,
            emissiveMap: material.emissiveMap,
            emissiveMapUv: material.emissiveMapUv,
            emissiveMapChannel: material.emissiveMapChannel,
            emissiveMapTiling: material.emissiveMapTiling.clone(),
            emissiveMapOffset: material.emissiveMapOffset.clone(),
            emissiveMapRotation: material.emissiveMapRotation,
            emissiveVertexColor: material.emissiveVertexColor,
            emissiveVertexColorChannel: material.emissiveVertexColorChannel
        });
        if (this.mode === 'lit') {
            // KHR_materials_unlit keeps its base colour in emissive, including its UV mapping.
            material.useLighting = true;
            material.useSkybox = true;
            material.diffuse.copy(material.emissive);
            material.diffuse.r *= material.emissiveIntensity;
            material.diffuse.g *= material.emissiveIntensity;
            material.diffuse.b *= material.emissiveIntensity;
            material.diffuseMap = material.emissiveMap;
            material.diffuseMapUv = material.emissiveMapUv;
            material.diffuseMapChannel = material.emissiveMapChannel;
            material.diffuseMapTiling.copy(material.emissiveMapTiling);
            material.diffuseMapOffset.copy(material.emissiveMapOffset);
            material.diffuseMapRotation = material.emissiveMapRotation;
            material.diffuseVertexColor = material.emissiveVertexColor;
            material.diffuseVertexColorChannel = material.emissiveVertexColorChannel;
            material.emissive.set(0, 0, 0);
            material.emissiveMap = null;
            material.emissiveVertexColor = false;
            material.update();
            return;
        }
        material.useLighting = false;
        material.useSkybox = false;
        material.emissive.copy(material.diffuse);
        material.emissiveIntensity = 1;
        material.emissiveMap = material.diffuseMap;
        material.emissiveMapUv = material.diffuseMapUv;
        material.emissiveMapChannel = material.diffuseMapChannel;
        material.emissiveMapTiling.copy(material.diffuseMapTiling);
        material.emissiveMapOffset.copy(material.diffuseMapOffset);
        material.emissiveMapRotation = material.diffuseMapRotation;
        material.emissiveVertexColor = material.diffuseVertexColor;
        material.emissiveVertexColorChannel = material.diffuseVertexColorChannel;
        // Match PlayCanvas's KHR_materials_unlit mapping: the baked colour is emitted once.
        material.diffuse.set(1, 1, 1);
        material.diffuseMap = null;
        material.diffuseVertexColor = false;
        material.update();
    }

    forget(material: Material) {
        if (material instanceof StandardMaterial) this.originals.delete(material);
    }

    clear() {
        this.originals.clear();
    }
}
