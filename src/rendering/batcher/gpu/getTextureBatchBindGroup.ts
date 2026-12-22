import { BindGroup } from '../../renderers/gpu/shader/BindGroup';
import { Texture } from '../../renderers/shared/texture/Texture';

import type { BindResource } from '../../renderers/gpu/shader/BindResource';
import type { TEXTURE_FORMATS } from '../../renderers/shared/texture/const';
import type { TextureSource } from '../../renderers/shared/texture/sources/TextureSource';
import type { Batch } from '../shared/Batcher';

const cachedGroups: Record<number, BindGroup> = {};

/** A cached batch releases all bindings when any of its textures is destroyed. */
class TextureBatchBindGroup extends BindGroup
{
    constructor(resources: Record<string, BindResource>, private readonly _batchKey: number)
    {
        super(resources);
    }

    protected override onResourceChange(resource: BindResource): void
    {
        if (resource.destroyed) this.destroy();
        else super.onResourceChange(resource);
    }

    /** @internal */
    public override destroy(): void
    {
        if (cachedGroups[this._batchKey] === this) delete cachedGroups[this._batchKey];

        super.destroy();
    }
}

/**
 * Releases cached texture bindings before the matching render-target pool is retired.
 * @param format - The texture format whose cached bindings are no longer used.
 * @internal
 */
export function clearTextureBatchBindGroups(format: TEXTURE_FORMATS): void
{
    for (const key in cachedGroups)
    {
        const group = cachedGroups[key];

        if (!group.resources)
        {
            delete cachedGroups[key];
            continue;
        }

        for (const index in group.resources)
        {
            const resource = group.resources[index];

            if (resource && (resource._resourceType !== 'textureSource' || (resource as TextureSource).format !== format))
            {
                continue;
            }

            group.destroy();
            delete cachedGroups[key];
            break;
        }
    }
}

/**
 * @param batch - Current draw batch.
 * @param maxTextures - Texture slots in the active shader.
 * @internal
 */
export function getBatchBindGroup(batch: Batch, maxTextures: number): BindGroup
{
    if (!batch.bindGroup?.resources)
    {
        batch.bindGroup = getTextureBatchBindGroup(batch.textures.textures, batch.textures.count, maxTextures);
    }

    return batch.bindGroup;
}

/**
 * @param textures
 * @param size
 * @param maxTextures
 * @internal
 */
export function getTextureBatchBindGroup(textures: TextureSource[], size: number, maxTextures: number)
{
    // The shader's texture limit determines how many padding slots the bind group needs.
    let uid = Math.imul(2166136261 ^ maxTextures, 16777619);

    for (let i = 0; i < size; i++)
    {
        uid ^= textures[i].uid;
        uid = Math.imul(uid, 16777619);
        uid >>>= 0;
    }

    return cachedGroups[uid] || generateTextureBatchBindGroup(textures, size, uid, maxTextures);
}

function generateTextureBatchBindGroup(textures: TextureSource[], size: number, key: number, maxTextures: number): BindGroup
{
    const bindGroupResources: Record<string, any> = {};

    let bindIndex = 0;

    for (let i = 0; i < size; i++)
    {
        bindGroupResources[bindIndex++] = textures[i].source;
        bindGroupResources[bindIndex++] = textures[i].style;
    }

    const bindGroup = new TextureBatchBindGroup(bindGroupResources, key);

    // The empty texture never changes and cannot be destroyed, so the padding slots take no listener:
    // watched, every cached group would stay on its listener list and slow each later removal.
    const empty = Texture.EMPTY.source;

    for (let i = size; i < maxTextures; i++)
    {
        bindGroup.setResourceUnwatched(empty, bindIndex++);
        bindGroup.setResourceUnwatched(empty.style, bindIndex++);
    }

    cachedGroups[key] = bindGroup;

    return bindGroup;
}
