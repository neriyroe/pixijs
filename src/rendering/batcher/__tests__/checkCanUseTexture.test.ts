import '~/rendering/renderers/shared/texture/sources/ImageSource';
import { DummyBatchableObject } from './DummyBatchableObject';
import { TestBatcher } from './TestBatcher';
import { getBatchBindGroup, InstructionSet, RendererType, Texture } from '~/rendering';

describe('checkCanUseTexture', () =>
{
    it('matches WebGPU texture padding to the renderer without retaining canvas elements', () =>
    {
        const batcher = new TestBatcher({ maxTextures: 8 });
        const element = new DummyBatchableObject();

        element.texture = Texture.WHITE;
        batcher.vertexSize = 6;

        for (const limit of [4, 8])
        {
            batcher.begin(RendererType.WEBGPU);
            batcher.add(element);
            batcher.finish(new InstructionSet());

            const batch = batcher.batches[0];
            const group = getBatchBindGroup(batch, limit);

            expect(batch.elements).toHaveLength(0);
            expect(group._resourceKeys).toHaveLength(limit * 2);
        }
    });

    it('reuses the first slot after a texture limit break and releases stale batches', () =>
    {
        const batcher = new TestBatcher({ maxTextures: 1 });
        const instructions = new InstructionSet();

        batcher.vertexSize = 6;
        batcher.begin();

        for (const texture of [Texture.WHITE, Texture.EMPTY, Texture.EMPTY])
        {
            const element = new DummyBatchableObject();

            element.texture = texture;
            batcher.add(element);
        }

        batcher.finish(instructions);
        expect(batcher.batchIndex).toBe(2);
        const second = batcher.batches[1];

        expect(second.elements).toHaveLength(2);
        expect(second.textures.count).toBe(1);

        batcher.begin();
        expect(second.textures.textures[0]).toBeNull();
        expect(second.elements).toHaveLength(0);
        expect(second.batcher).toBeNull();
    });

    it('should return false if a texture source is not already in a batch', () =>
    {
        const batcher = new TestBatcher({ maxTextures: 16 });

        const batchableObject = new DummyBatchableObject();

        batchableObject.texture = Texture.WHITE;

        batcher.begin();
        batcher.add(batchableObject);
        batcher.finish(new InstructionSet());

        expect(batcher.checkAndUpdateTexture(batchableObject, Texture.WHITE)).toBeTrue();
    });

    it('should return true if a texture source is not already in a batch', () =>
    {
        const batcher = new TestBatcher({ maxTextures: 16 });

        const batchableObject = new DummyBatchableObject();

        batchableObject.texture = Texture.WHITE;

        batcher.begin();
        batcher.add(batchableObject);
        batcher.break(new InstructionSet());

        batchableObject.texture = Texture.EMPTY;

        expect(batcher.checkAndUpdateTexture(batchableObject, Texture.EMPTY)).toBeFalse();
    });
});
