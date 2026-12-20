import { TextureSource } from '../../shared/texture/sources/TextureSource';

import type { WebGPURenderer } from '../WebGPURenderer';

/**
 * The multisampled colour texture an antialiased texture is drawn into, and resolved from, by every render
 * target over it. Made on first render into the texture, and destroyed with its GPU data, so it lives as
 * long as the texture's GPU texture, not as long as a render target. A canvas has no GPU data, so its
 * render target keeps one of its own.
 * @internal
 */
export class GpuMsaaTexture
{
    private readonly _source: TextureSource;
    public texture: GPUTexture;
    public view: GPUTextureView;
    /**
     * Never stored, so a pass that reopens it restores it from the resolved texture (see GpuMsaaRestore).
     * Always on tile-based GPUs; elsewhere storing it is cheaper, so only when the texture is marked
     * `transient`. Read once, when it is made.
     */
    public readonly transient: boolean;

    /**
     * @param renderer - the renderer whose device makes it
     * @param source - the texture it holds the samples of, which sets its format and size
     */
    constructor(renderer: WebGPURenderer, source: TextureSource)
    {
        this.transient = renderer.device.extensions.tileBased || source.transient;

        // The texture system accounts for the samples once, even when several targets share them.
        this._source = new TextureSource({
            label: source.label,
            width: source.pixelWidth,
            height: source.pixelHeight,
            resolution: 1,
            arrayLayerCount: source.depthOrArrayLayers,
            format: source.format,
            sampleCount: 4,
            mipLevelCount: 1,
            autoGenerateMipmaps: false,
            autoGarbageCollect: false,
            transient: this.transient,
            renderTarget: true,
        });
        this.texture = renderer.texture.getGpuSource(this._source);
        this.view = this.texture.createView();
    }

    public destroy(): void
    {
        this._source.destroy();
        this.texture = null;
        this.view = null;
    }
}
