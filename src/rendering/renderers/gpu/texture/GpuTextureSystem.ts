import { DOMAdapter } from '../../../../environment/adapter';
import { extensions, ExtensionType } from '../../../../extensions/Extensions';
import { type GPUData } from '../../../../scene/view/ViewContainer';
import { GCManagedHash } from '../../../../utils/data/GCManagedHash';
import { UniformGroup } from '../../shared/shader/UniformGroup';
import { CanvasPool } from '../../shared/texture/CanvasPool';
import { canvasAllowedFormats } from '../renderTarget/GpuRenderTargetAdaptor';
import { BindGroup } from '../shader/BindGroup';
import { GpuMsaaTexture } from './GpuMsaaTexture';
import { gpuUploadBufferImageResource } from './uploaders/gpuUploadBufferImageResource';
import { blockDataMap, gpuUploadCompressedTextureResource } from './uploaders/gpuUploadCompressedTextureResource';
import { createGpuUploadCubeTextureResource } from './uploaders/gpuUploadCubeTextureResource';
import { gpuUploadImageResource } from './uploaders/gpuUploadImageSource';
import { gpuUploadVideoResource } from './uploaders/gpuUploadVideoSource';
import { assertMipmap3dTexture, Gpu3dMipmapGenerator } from './utils/Gpu3dMipmapGenerator';
import { GpuMipmapGenerator } from './utils/GpuMipmapGenerator';

import type { ICanvas } from '../../../../environment/canvas/ICanvas';
import type { System } from '../../shared/system/System';
import type { CanvasGenerator, GetPixelsOutput } from '../../shared/texture/GenerateCanvas';
import type { TextureSource } from '../../shared/texture/sources/TextureSource';
import type { BindableTexture, Texture } from '../../shared/texture/Texture';
import type { TextureStyle } from '../../shared/texture/TextureStyle';
import type { GPU } from '../GpuDeviceSystem';
import type { WebGPURenderer } from '../WebGPURenderer';
import type { GpuTextureUploader } from './uploaders/GpuTextureUploader';

/**
 * Stores GPU-specific data for a Texture instance in WebGL context.
 * @internal
 */
export class GPUTextureGpuData implements GPUData
{
    public gpuTexture: GPUTexture;
    public textureView: GPUTextureView = null;
    public textureViews: Record<string, GPUTextureView> = Object.create(null);
    /** GPU bytes the texture system allocated for this texture; 0 for a texture another library owns. */
    public readonly bytes: number;
    /** The samples of an antialiased texture, made on first render into it (see {@link GpuTextureSystem.getMsaaTexture}). */
    public msaa: GpuMsaaTexture | null = null;

    constructor(gpuTexture: GPUTexture, bytes = 0)
    {
        this.gpuTexture = gpuTexture;
        this.bytes = bytes;
    }

    /** Destroys this GPU data instance. */
    public destroy(): void
    {
        this.gpuTexture.destroy();
        this.msaa?.destroy();
        this.textureView = null;
        this.textureViews = null;
        this.gpuTexture = null;
        this.msaa = null;
    }
}

/** formats that have an `-srgb` version (8-bit RGBA/BGRA and the compressed colour formats) */
const SRGB_CAPABLE = /^(rgba8|bgra8|bc[1237]-rgba-|etc2-rgb8|etc2-rgb8a1|etc2-rgba8|astc-\d+x\d+-)unorm$/;

/**
 * Declares the `-srgb` version of a format as an extra view format, so any texture that has one can
 * also be bound through an sRGB `TextureView` (the GPU decodes gamma when sampling) from the same bytes.
 * Pixi's own rendering keeps using the plain view. Declaring it measured free on Apple, Mali, Adreno
 * and PowerVR GPUs.
 * @param format - the texture's format
 */
function srgbViewFormat(format: GPUTextureFormat): GPUTextureFormat[] | undefined
{
    return SRGB_CAPABLE.test(format) ? [`${format}-srgb` as GPUTextureFormat] : undefined;
}

/**
 * Builds a cache key covering every view-affecting field of a GPUTextureViewDescriptor —
 * two descriptors selecting different subresources (mips, layers, aspects, formats) must
 * never share a cached GPUTextureView. Only runs when bind groups / pass descriptors are
 * (re)built, never per draw.
 * @param viewDescriptor
 */
function getViewDescriptorKey(viewDescriptor: GPUTextureViewDescriptor): string
{
    return `${viewDescriptor.format || ''}.${viewDescriptor.dimension || ''}.${viewDescriptor.aspect || ''}.`
        + `${viewDescriptor.baseMipLevel || 0}.${viewDescriptor.mipLevelCount || ''}.`
        + `${viewDescriptor.baseArrayLayer || 0}.${viewDescriptor.arrayLayerCount || ''}`;
}

const PACKED_TEXEL_BYTES: Record<string, number> = {
    stencil8: 1, depth16unorm: 2, depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4,
    'depth32float-stencil8': 8, rgb9e5ufloat: 4, rgb10a2unorm: 4, rgb10a2uint: 4, rg11b10ufloat: 4,
};
const CHANNELS: Record<string, number> = { r: 1, rg: 2, rgba: 4, bgra: 4 };

/** @param descriptor - Texture whose byte count includes every mip, layer and sample. */
function getTextureBytes(descriptor: GPUTextureDescriptor): number
{
    const { width, height = 1, depthOrArrayLayers = 1 } = descriptor.size as GPUExtent3DDict;
    const format = descriptor.format;
    const astc = (/^astc-(\d+)x(\d+)/).exec(format);
    const plain = (/^(rgba|bgra|rg|r)(8|16|32)/).exec(format);
    let block = { bytes: PACKED_TEXEL_BYTES[format] ?? 4, width: 1, height: 1 };

    if (astc) block = { bytes: 16, width: Number(astc[1]), height: Number(astc[2]) };
    else if ((/^(bc[14]-|etc2-rgb8|eac-r11)/).test(format)) block = { bytes: 8, width: 4, height: 4 };
    else if ((/^(bc|etc2|eac)/).test(format)) block = { bytes: 16, width: 4, height: 4 };
    else if (plain) block.bytes = CHANNELS[plain[1]] * Number(plain[2]) / 8;

    let bytes = 0;

    for (let mip = 0; mip < (descriptor.mipLevelCount ?? 1); mip++)
    {
        const depth = descriptor.dimension === '3d' ? Math.max(1, depthOrArrayLayers >> mip) : depthOrArrayLayers;

        bytes += Math.ceil(Math.max(1, width >> mip) / block.width)
            * Math.ceil(Math.max(1, height >> mip) / block.height) * block.bytes * depth;
    }

    return bytes * (descriptor.sampleCount ?? 1);
}

/**
 * The system that handles textures for the GPU.
 * @category rendering
 * @advanced
 */
export class GpuTextureSystem implements System, CanvasGenerator
{
    /** @ignore */
    public static extension = {
        type: [
            ExtensionType.WebGPUSystem,
        ],
        name: 'texture',
    } as const;

    /**
     * Optional uploaders registered via {@link ExtensionType.TextureUploaderWebGPU}. Each entry is
     * merged into {@link _uploads} at construction time, so import order matters: register the
     * extension before creating the renderer.
     * @internal
     */
    public static readonly uploadExtensions: Record<string, GpuTextureUploader> = Object.create(null);

    protected CONTEXT_UID: number;
    private _gpuSamplers: Record<string, GPUSampler> = Object.create(null);
    private _bindGroupHash: Record<string, BindGroup> = Object.create(null);

    private readonly _uploads: Record<string, GpuTextureUploader>;

    private _gpu: GPU;
    private _mipmapGenerator?: GpuMipmapGenerator;
    private _mipmap3dGenerator?: Gpu3dMipmapGenerator;

    private readonly _renderer: WebGPURenderer;
    private readonly _managedTextures: GCManagedHash<TextureSource>;
    private _gpuBytes = 0;
    /**
     * @deprecated since 8.15.0
     */
    public get managedTextures(): Readonly<TextureSource[]> { return Object.values(this._managedTextures.items); }

    /** GPU bytes of every texture this system created and still holds, at each format's nominal footprint. */
    public get gpuBytes(): number
    {
        return this._gpuBytes;
    }

    /** @param source - Texture whose GPU allocation to report, or zero when absent or externally owned. */
    public getGpuBytes(source: TextureSource): number
    {
        return (source._gpuData[this._renderer.uid] as GPUTextureGpuData)?.bytes ?? 0;
    }

    constructor(renderer: WebGPURenderer)
    {
        this._renderer = renderer;
        renderer.gc.addCollection(this, '_bindGroupHash', 'hash');

        this._managedTextures = new GCManagedHash({
            renderer,
            type: 'resource',
            onUnload: this.onSourceUnload.bind(this),
            name: 'gpuTextureSource'
        });

        const baseUploaders = {
            image: gpuUploadImageResource,
            buffer: gpuUploadBufferImageResource,
            video: gpuUploadVideoResource,
            compressed: gpuUploadCompressedTextureResource,
            ...GpuTextureSystem.uploadExtensions,
        };

        this._uploads = {
            ...baseUploaders,
            cube: createGpuUploadCubeTextureResource(baseUploaders),
        };
    }

    protected contextChange(gpu: GPU): void
    {
        this._gpu = gpu;

        // everything created by the previous device died with it
        this._managedTextures.removeAll();
        this._gpuSamplers = Object.create(null);
        this._mipmapGenerator = null;
        this._mipmap3dGenerator = null;
    }

    /**
     * Initializes a texture source, if it has already been initialized nothing will happen.
     * @param source - The texture source to initialize.
     * @returns The initialized texture source.
     */
    public initSource(source: TextureSource): GPUTexture
    {
        return (source._gpuData[this._renderer.uid] as GPUTextureGpuData)?.gpuTexture || this._initSource(source);
    }

    private _initSource(source: TextureSource): GPUTexture
    {
        if (source.autoGenerateMipmaps)
        {
            // fail before allocating a mip chain that could never be filled
            if (source.dimension === '3d') assertMipmap3dTexture(source.format, source.storage);

            const biggestDimension = Math.max(source.pixelWidth, source.pixelHeight, source.depth);

            source.mipLevelCount = Math.floor(Math.log2(biggestDimension)) + 1;
        }

        let usage: number;
        let viewFormats: GPUTextureFormat[];

        if (source.sampleCount > 1)
        {
            // MSAA textures are rendered into and resolved — never uploaded or copied — so they need
            // RENDER_ATTACHMENT, and only stored depth is ever sampled.
            usage = GPUTextureUsage.RENDER_ATTACHMENT;

            if (source.transient)
            {
                // TRANSIENT_ATTACHMENT goes on top when the browser exposes the bit. The render target adaptor
                // never loads or stores a transient MSAA buffer.
                if (this._renderer.device.extensions.transientAttachment)
                {
                    usage |= GPUTextureUsage.TRANSIENT_ATTACHMENT;
                }
            }
            else if (source.format.includes('depth'))
            {
                // copyDepthTexture resolves stored multisampled depth with a shader that reads its samples
                usage |= GPUTextureUsage.TEXTURE_BINDING;
            }
        }
        else
        {
            usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;

            if (source.uploadMethodId !== 'compressed')
            {
                usage |= GPUTextureUsage.COPY_SRC;

                // a render attachment costs placement and compression, so only targets and render-pass uploads take it
                if (source.renderTarget || this._uploads[source.uploadMethodId]?.needsRenderAttachment?.(source))
                {
                    usage |= GPUTextureUsage.RENDER_ATTACHMENT;
                }
            }

            if (source.storage) usage |= GPUTextureUsage.STORAGE_BINDING;

            viewFormats = srgbViewFormat(source.format);
        }

        const blockData = blockDataMap[source.format] || { blockBytes: 4, blockWidth: 1, blockHeight: 1 };

        const width = Math.ceil(source.pixelWidth / blockData.blockWidth) * blockData.blockWidth;
        const height = Math.ceil(source.pixelHeight / blockData.blockHeight) * blockData.blockHeight;

        const textureDescriptor: GPUTextureDescriptor = {
            label: source.label,
            // WebGPU cube textures are 2D textures with 6 array layers and a cube view.
            size: { width, height, depthOrArrayLayers: source.depthOrArrayLayers },
            format: source.format,
            viewFormats,
            sampleCount: source.sampleCount,
            mipLevelCount: source.mipLevelCount,
            dimension: source.dimension,
            usage
        };

        const gpuTexture = this._gpu.device.createTexture(textureDescriptor);
        const gpuData = new GPUTextureGpuData(gpuTexture, getTextureBytes(textureDescriptor));

        source._gpuData[this._renderer.uid] = gpuData;
        this._gpuBytes += gpuData.bytes;

        const added = this._managedTextures.add(source);

        if (added)
        {
            source.on('update', this.onSourceUpdate, this);
            source.on('resize', this.onSourceResize, this);
            source.on('updateMipmaps', this.onUpdateMipmaps, this);
        }

        this.onSourceUpdate(source);

        return gpuTexture;
    }

    protected onSourceUpdate(source: TextureSource): void
    {
        const gpuTexture = this.getGpuSource(source);

        // destroyed!
        if (!gpuTexture) return;

        if (this._uploads[source.uploadMethodId])
        {
            this._uploads[source.uploadMethodId].upload(source, gpuTexture, this._gpu);
        }

        if (source.autoGenerateMipmaps && source.mipLevelCount > 1)
        {
            this.onUpdateMipmaps(source);
        }
    }

    protected onUpdateMipmaps(source: TextureSource): void
    {
        const gpuTexture = this.getGpuSource(source);

        if (source.dimension === '3d')
        {
            this._mipmap3dGenerator ??= new Gpu3dMipmapGenerator(this._gpu.device);
            this._mipmap3dGenerator.generateMipmap(gpuTexture);

            return;
        }

        this._mipmapGenerator ??= new GpuMipmapGenerator(this._gpu.device);
        this._mipmapGenerator.generateMipmap(gpuTexture);
    }

    protected onSourceUnload(source: TextureSource): void
    {
        this._gpuBytes -= this.getGpuBytes(source);
        source.off('update', this.onSourceUpdate, this);
        source.off('resize', this.onSourceResize, this);
        source.off('updateMipmaps', this.onUpdateMipmaps, this);
    }

    protected onSourceResize(source: TextureSource): void
    {
        source._gcLastUsed = this._renderer.gc.now;

        const gpuData = source._gpuData[this._renderer.uid] as GPUTextureGpuData;
        const gpuTexture = gpuData?.gpuTexture;

        if (!gpuTexture)
        {
            this.initSource(source);
        }
        else if (gpuTexture.width !== source.pixelWidth || gpuTexture.height !== source.pixelHeight)
        {
            this._gpuBytes -= gpuData.bytes;
            gpuData.destroy();
            this._bindGroupHash[source.uid] = null;
            source._gpuData[this._renderer.uid] = null;
            this.initSource(source);
        }
    }

    private _initSampler(sampler: TextureStyle): GPUSampler
    {
        this._gpuSamplers[sampler._resourceId] = this._gpu.device.createSampler(sampler);

        return this._gpuSamplers[sampler._resourceId];
    }

    public getGpuSampler(sampler: TextureStyle): GPUSampler
    {
        return this._gpuSamplers[sampler._resourceId] || this._initSampler(sampler);
    }

    public getGpuSource(source: TextureSource): GPUTexture
    {
        source._gcLastUsed = this._renderer.gc.now;

        return (source._gpuData[this._renderer.uid] as GPUTextureGpuData)?.gpuTexture || this.initSource(source);
    }

    /**
     * The multisampled texture an antialiased texture is drawn into, made on first use. It belongs to the
     * texture, so every render target over the texture shares its samples, and it goes with the texture's GPU
     * texture: when the texture is destroyed, unloaded or resized.
     * @param source - the antialiased texture
     * @returns its multisampled texture
     */
    public getMsaaTexture(source: TextureSource): GpuMsaaTexture
    {
        this.getGpuSource(source);

        const gpuData = source._gpuData[this._renderer.uid] as GPUTextureGpuData;

        gpuData.msaa ??= new GpuMsaaTexture(this._renderer, source);

        return gpuData.msaa;
    }

    /**
     * this returns s bind group for a specific texture, the bind group contains
     * - the texture source
     * - the texture style
     * - the texture matrix
     * This is cached so the bind group should only be created once per texture
     * @param texture - the texture you want the bindgroup for
     * @returns the bind group for the texture
     */
    public getTextureBindGroup(texture: Texture)
    {
        return this._bindGroupHash[texture.uid] || this._createTextureBindGroup(texture);
    }

    private _createTextureBindGroup(texture: Texture)
    {
        const source = texture.source;

        this._bindGroupHash[texture.uid] = new BindGroup({
            0: source,
            1: source.style,
            2: new UniformGroup({
                uTextureMatrix: { type: 'mat3x3<f32>', value: texture.textureMatrix.mapCoord },
            })
        });

        return this._bindGroupHash[texture.uid];
    }

    public getTextureView(texture: BindableTexture, viewDescriptor?: GPUTextureViewDescriptor)
    {
        const source = texture.source;

        source._gcLastUsed = this._renderer.gc.now;
        let gpuData = source._gpuData[this._renderer.uid] as GPUTextureGpuData;

        if (!gpuData)
        {
            this.initSource(source);
            gpuData = source._gpuData[this._renderer.uid] as GPUTextureGpuData;
        }

        const descriptorKey = viewDescriptor ? getViewDescriptorKey(viewDescriptor) : 0;

        gpuData.textureViews[descriptorKey] ||= gpuData.gpuTexture.createView({
            dimension: source.viewDimension,
            ...viewDescriptor
        });

        return gpuData.textureViews[descriptorKey];
    }

    public getTextureRenderTargetView(
        texture: BindableTexture,
        mipLevel = 0,
        layer = 0,
        viewDescriptor?: GPUTextureViewDescriptor
    )
    {
        const source = texture.source;

        source._gcLastUsed = this._renderer.gc.now;
        let gpuData = source._gpuData[this._renderer.uid] as GPUTextureGpuData;

        if (!gpuData)
        {
            this.initSource(source);
            gpuData = source._gpuData[this._renderer.uid] as GPUTextureGpuData;
        }

        // a 3D texture renders through a whole-volume view, and the pass picks the slice with `depthSlice`
        const is3D = source.dimension === '3d';

        if (is3D) layer = 0;

        // numeric fast path for the common case; explicit descriptors get the full string key.
        // (+1 keeps mip 0 / layer 0 distinct from the default bind view at key 0)
        let descriptorKey: string | number = (layer * (source.mipLevelCount || 1)) + mipLevel + 1;

        if (viewDescriptor)
        {
            descriptorKey = `${descriptorKey}.${getViewDescriptorKey(viewDescriptor)}`;
        }

        gpuData.textureViews[descriptorKey] ||= gpuData.gpuTexture.createView({
            dimension: is3D ? '3d' : '2d',
            baseMipLevel: mipLevel,
            mipLevelCount: 1,
            baseArrayLayer: layer,
            arrayLayerCount: 1,
            ...viewDescriptor
        });

        return gpuData.textureViews[descriptorKey];
    }

    public generateCanvas(texture: Texture): ICanvas
    {
        const renderer = this._renderer;

        const commandEncoder = renderer.gpu.device.createCommandEncoder();

        // create canvas
        const canvas = DOMAdapter.get().createCanvas();

        canvas.width = texture.source.pixelWidth;
        canvas.height = texture.source.pixelHeight;

        const context = canvas.getContext('webgpu') as unknown as GPUCanvasContext;

        // the copy below needs the canvas in the source's format (an -srgb suffix aside), which needn't be
        // the preferred one: Android prefers rgba8unorm while render textures default to bgra8unorm
        const sourceFormat = texture.source.format.replace('-srgb', '');
        const format = canvasAllowedFormats[sourceFormat]
            ? sourceFormat as GPUTextureFormat
            : DOMAdapter.get().getNavigator().gpu.getPreferredCanvasFormat();

        context.configure({
            device: renderer.gpu.device,

            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
            format,
            alphaMode: 'premultiplied',
        });

        commandEncoder.copyTextureToTexture({
            texture: renderer.texture.getGpuSource(texture.source),
            origin: {
                x: 0,
                y: 0,
            },
        }, {
            texture: context.getCurrentTexture(),
        }, {
            width: canvas.width,
            height: canvas.height,
        });

        renderer.encoder.submit([commandEncoder.finish()]);

        return canvas;
    }

    public getPixels(texture: Texture): GetPixelsOutput
    {
        const webGPUCanvas = this.generateCanvas(texture);

        const canvasAndContext = CanvasPool.getOptimalCanvasAndContext(webGPUCanvas.width, webGPUCanvas.height);

        const context = canvasAndContext.context;

        context.drawImage(webGPUCanvas, 0, 0);

        const { width, height } = webGPUCanvas;

        const imageData = context.getImageData(0, 0, width, height);

        const pixels = new Uint8ClampedArray(imageData.data.buffer);

        CanvasPool.returnCanvasAndContext(canvasAndContext);

        return { pixels, width, height };
    }

    public destroy(): void
    {
        this._managedTextures.destroy();
        for (const k of Object.keys(this._bindGroupHash))
        {
            const key = Number(k);
            const bindGroup = this._bindGroupHash[key];

            bindGroup?.destroy();
        }

        (this._renderer as null) = null;
        this._gpu = null;
        this._mipmapGenerator = null;
        this._mipmap3dGenerator = null;
        this._gpuSamplers = null;
        this._bindGroupHash = null;
    }
}

extensions.handleByMap(ExtensionType.TextureUploaderWebGPU, GpuTextureSystem.uploadExtensions);
