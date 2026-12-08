// WebGPU flag constants (spec values) so we don't depend on globals being typed/present at import time.
export const BU = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 } as const;
export const TU = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 } as const;
export const SS = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 } as const;
export const MAP_READ = 1;
