/**
 * @shards/core: the shard runtime shared by the static site and the editor.
 *
 * - recipe: the JSON schema a shard is saved as, its validation and helpers;
 * - camera: the camera-response mapping (pose or accumulate);
 * - styles: presentation styles, one module per style;
 * - render: ShardView, which draws a recipe with WebGPU (or WebGL 2).
 */
export * from './recipe/index';
export * from './random';
export * from './camera/response';
export { ShardView, sphere, type Backend, type BusyState, type CaptureFormat, type RenderMode, type ShardViewEvents, type ShardViewOptions, type ViewRegion } from './render/view';
export { ShardUniforms } from './render/uniforms';
export { ModelPreview } from './render/preview';
export { MediaLoader, type LoadedMedia, type MediaLoaderOptions } from './media/loader';
export { AudioEngine } from './media/audio';
export { STYLES, styleModule, styleModulesFor } from './styles/index';
export { linkShards, placeShards, shardNetwork, type NetworkLink, type NetworkNode, type ShardNetwork } from './network/layout';
export { NetworkMap, type NetworkMapOptions } from './network/map';
