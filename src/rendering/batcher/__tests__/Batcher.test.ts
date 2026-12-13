import '~/rendering/renderers/shared/texture/sources/ImageSource';
import { BatchGeometry } from '../shared/BatchGeometry';
import { TestBatcher } from './TestBatcher';
import { BatchableSprite } from '~/scene';

describe('Batcher', () =>
{
    it('coalesces retained sprite edits without losing a deferred upload', () =>
    {
        const batcher = new TestBatcher({ maxTextures: 16, attributesInitialSize: 120 });
        const sprites = Array.from({ length: 5 }, () => new BatchableSprite());

        batcher.geometry = new BatchGeometry();
        batcher.vertexSize = 6;
        batcher.begin();
        sprites.forEach((sprite) => batcher.add(sprite));

        const buffer = batcher.geometry.buffers[0];
        const update = jest.spyOn(buffer, 'update');

        buffer.setDataWithSize(batcher.attributeBuffer.float32View, batcher.attributeSize, false);
        batcher.upload();
        expect(update).toHaveBeenLastCalledWith(480, 0);

        buffer._updateID = 0;
        batcher.updateElement(sprites[3]);
        batcher.updateElement(sprites[1]);
        batcher.upload();
        expect(update).toHaveBeenLastCalledWith(288, 96);

        expect(batcher.updateElement(sprites[1], true)).toBeFalse();
        batcher.upload();
        expect(update).toHaveBeenCalledTimes(2);

        batcher.updateElement(sprites[4]);
        batcher.upload();
        expect(update).toHaveBeenLastCalledWith(480, 0);
    });

    it('should ensure attribute size and resize correctly', () =>
    {
        const batcher = new TestBatcher({
            maxTextures: 16,
            attributesInitialSize: 2 * 6,
            indicesInitialSize: 1,
        });

        expect(batcher.attributeBuffer.float32View).toHaveLength(2 * 6);

        batcher.ensureAttributeBuffer(30);

        expect(batcher.attributeBuffer.float32View).toHaveLength(30);

        batcher.ensureAttributeBuffer(34);

        const ref = batcher.attributeBuffer;

        expect(batcher.attributeBuffer.float32View).toHaveLength(60);

        batcher.ensureAttributeBuffer(36);

        expect(batcher.attributeBuffer.float32View).toHaveLength(60);

        expect(batcher.attributeBuffer).toBe(ref);
    });

    it('should ensure index size and resize correctly', () =>
    {
        const batcher = new TestBatcher({
            maxTextures: 16,
            attributesInitialSize: 2 * 6,
            indicesInitialSize: 2,
        });

        expect(batcher.indexBuffer).toHaveLength(2);
        // disable until i get to the bottom of uint 16 vs uint 32
        expect(batcher.indexBuffer.BYTES_PER_ELEMENT).toBe(2);

        batcher.ensureIndexBuffer(30);

        expect(batcher.indexBuffer).toHaveLength(30);

        batcher.ensureIndexBuffer(34);

        const ref = batcher.indexBuffer;

        expect(batcher.indexBuffer).toHaveLength(46);

        batcher.ensureIndexBuffer(36);

        expect(batcher.indexBuffer).toHaveLength(46);
        // disable until i get to the bottom of uint 16 vs uint 32
        // expect(batcher.indexBuffer.BYTES_PER_ELEMENT).toBe(2);

        expect(batcher.indexBuffer).toBe(ref);

        batcher.ensureIndexBuffer(70000);

        expect(batcher.indexBuffer).toHaveLength(70000);
        // disable until i get to the bottom of uint 16 vs uint 32
        // expect(batcher.indexBuffer.BYTES_PER_ELEMENT).toBe(4);
    });
});
