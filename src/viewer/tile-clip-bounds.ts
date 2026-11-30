import { Mat4, MeshInstance, Vec3 } from 'playcanvas';

import { getCachedMeshGeometry, type CachedMeshGeometry } from './controllers/mesh-raycast';

type BoundsEntry = {
    geometry: CachedMeshGeometry | null;
    bounds: Float64Array;
    primitive: number;
    offset: number;
    complete: boolean;
};

/** Small, conservative spatial bounds for rigid tiles whose enclosing box contains the camera. */
export class TileClipBounds {
    private entries = new WeakMap<object, BoundsEntry | null>();

    private frame = -1;

    private trianglesLeft = 0;

    private readsLeft = 0;

    private inverse = new Mat4();

    private local = new Vec3();

    pending = false;

    // Reset the shared preprocessing budget once per application frame, including idle fits.
    // @param frame - Application frame counter.
    //
    beginFrame(frame: number) {
        if (frame !== this.frame) {
            this.frame = frame;
            this.trianglesLeft = 512;
            this.readsLeft = 1;
            this.pending = false;
        }
    }

    /**
     * Refine a coarse distance without an unbounded triangle scan on the rendering path.
     * New geometry reads are limited to one small mesh and 512 triangles per frame. Until
     * every triangle has been enclosed, the original conservative distance remains valid.
     *
     * @param mesh - Rigid tile mesh to examine.
     * @param point - Current camera position in world units.
     * @param frame - Application frame, shared by all fits in this frame.
     * @param cache - Existing geometry cache shared with walking probes.
     * @returns Conservative squared world distance, or zero while bounds are unavailable.
     */
    distanceSquared(mesh: MeshInstance, point: Vec3, frame: number, cache: WeakMap<object, CachedMeshGeometry | null>): number {
        this.beginFrame(frame);
        if (mesh.skinInstance || mesh.morphInstance || mesh.instancingData) return 0;
        let entry = this.entries.get(mesh.mesh);
        if (entry === undefined) {
            // Large/animated meshes retain their ordinary bounds; never copy a huge buffer
            // merely to fit the camera. Geoscan's small streamed chunks fit under this cap.
            const count = mesh.mesh.primitive.reduce((sum, primitive) => sum + primitive.count, 0);
            const indexCount = mesh.mesh.indexBuffer[0]?.numIndices ?? 0;
            if (mesh.mesh.vertexBuffer.getNumVertices() > 12000 || count > 24000 || indexCount > 24000) {
                this.entries.set(mesh.mesh, null);
                return 0;
            }
            if (!this.readsLeft) {
                this.pending = true;
                return 0;
            }
            this.readsLeft--;
            const geometry = getCachedMeshGeometry(mesh, cache);
            if (!geometry) {
                this.entries.set(mesh.mesh, null);
                return 0;
            }
            const bounds = new Float64Array(64 * 6);
            for (let i = 0; i < bounds.length; i += 6) {
                bounds.fill(Infinity, i, i + 3);
                bounds.fill(-Infinity, i + 3, i + 6);
            }
            entry = { geometry, bounds, primitive: 0, offset: 0, complete: false };
            this.entries.set(mesh.mesh, entry);
        }
        if (!entry) return 0;
        if (!entry.complete) this.extend(entry, mesh);
        if (!entry.complete) {
            this.pending = true;
            return 0;
        }

        const matrix = mesh.node.getWorldTransform();
        const m = matrix.data;
        const determinant = m[0] * (m[5] * m[10] - m[6] * m[9]) -
            m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
        if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-20) return 0;
        this.inverse.invert(matrix).transformPoint(point, this.local);
        const d = this.inverse.data;
        // The inverse Frobenius norm bounds its spectral norm, including nonuniform scale
        // and shear. Dividing by it cannot overestimate the safe world-space clearance.
        const inverseScaleSquared = d[0] ** 2 + d[1] ** 2 + d[2] ** 2 + d[4] ** 2 + d[5] ** 2 +
            d[6] ** 2 + d[8] ** 2 + d[9] ** 2 + d[10] ** 2;
        let closest = Infinity;
        const b = entry.bounds;
        for (let i = 0; i < b.length; i += 6) {
            if (b[i] === Infinity) continue;
            const dx = Math.max(0, b[i] - this.local.x, this.local.x - b[i + 3]);
            const dy = Math.max(0, b[i + 1] - this.local.y, this.local.y - b[i + 4]);
            const dz = Math.max(0, b[i + 2] - this.local.z, this.local.z - b[i + 5]);
            closest = Math.min(closest, dx * dx + dy * dy + dz * dz);
        }
        return Number.isFinite(closest) && inverseScaleSquared > 0 ? closest / inverseScaleSquared : 0;
    }

    private extend(entry: BoundsEntry, mesh: MeshInstance) {
        const geometry = entry.geometry!;
        const { positions, indices, primitives } = geometry;
        const box = mesh.mesh.aabb;
        const min = box.getMin();
        const size = box.halfExtents;
        while (entry.primitive < primitives.length && this.trianglesLeft > 0) {
            const primitive = primitives[entry.primitive];
            const start = primitive.base + entry.offset;
            if (entry.offset + 2 >= primitive.count) {
                entry.primitive++;
                entry.offset = 0;
                continue;
            }
            entry.offset += 3;
            this.trianglesLeft--;
            const a = ((primitive.indexed ? indices![start] : start) + primitive.baseVertex) * 3;
            const b = ((primitive.indexed ? indices![start + 1] : start + 1) + primitive.baseVertex) * 3;
            const c = ((primitive.indexed ? indices![start + 2] : start + 2) + primitive.baseVertex) * 3;
            if (Math.min(a, b, c) < 0 || Math.max(a, b, c) + 2 >= positions.length) continue;
            const cx = (positions[a] + positions[b] + positions[c]) / 3;
            const cy = (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3;
            const cz = (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3;
            const x = Math.max(0, Math.min(3, Math.floor((cx - min.x) * 2 / (size.x || 1))));
            const y = Math.max(0, Math.min(3, Math.floor((cy - min.y) * 2 / (size.y || 1))));
            const z = Math.max(0, Math.min(3, Math.floor((cz - min.z) * 2 / (size.z || 1))));
            const cell = (x + 4 * y + 16 * z) * 6;
            for (let axis = 0; axis < 3; axis++) {
                entry.bounds[cell + axis] = Math.min(entry.bounds[cell + axis], positions[a + axis], positions[b + axis], positions[c + axis]);
                entry.bounds[cell + axis + 3] = Math.max(entry.bounds[cell + axis + 3], positions[a + axis], positions[b + axis], positions[c + axis]);
            }
        }
        if (entry.primitive === primitives.length) {
            entry.complete = true;
            entry.geometry = null;
        }
    }
}
