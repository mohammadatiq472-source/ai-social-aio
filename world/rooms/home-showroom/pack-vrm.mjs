import sharp from 'sharp';

const jsonType = 0x4e4f534a;
const binType = 0x004e4942;
const align = (length) => Math.ceil(length / 4) * 4;

export async function packResidentVrm(source) {
  if (source.length < 28 || source.toString('ascii', 0, 4) !== 'glTF' || source.readUInt32LE(4) !== 2) return source;
  const jsonLength = source.readUInt32LE(12);
  const nextChunk = 20 + jsonLength;
  if (nextChunk + 8 > source.length || source.readUInt32LE(16) !== jsonType || source.readUInt32LE(nextChunk + 4) !== binType) return source;
  const binaryLength = source.readUInt32LE(nextChunk);
  if (nextChunk + 8 + binaryLength !== source.length) return source;
  const gltf = JSON.parse(source.subarray(20, nextChunk));
  if (gltf.buffers?.length !== 1 || gltf.buffers[0].uri || !gltf.bufferViews
    || gltf.bufferViews.some((view) => view.buffer !== 0 || view.extensions)) return source;

  const content = gltf.bufferViews.map(({ byteOffset = 0, byteLength }) => {
    if (byteOffset + byteLength > binaryLength) throw new Error('Invalid embedded VRM buffer view');
    return source.subarray(nextChunk + 8 + byteOffset, nextChunk + 8 + byteOffset + byteLength);
  });
  for (const image of gltf.images ?? []) {
    if (!['image/png', 'image/jpeg'].includes(image.mimeType) || !Number.isInteger(image.bufferView)) continue;
    const index = image.bufferView;
    if (gltf.accessors.some((accessor) => accessor.bufferView === index
      || accessor.sparse?.indices.bufferView === index || accessor.sparse?.values.bufferView === index)) continue;
    const decoder = sharp(content[index]);
    const { width, height } = await decoder.metadata();
    if (Math.max(width, height) <= 2048) continue;
    decoder.resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true });
    content[index] = await (image.mimeType === 'image/png'
      ? decoder.png({ compressionLevel: 8 }) : decoder.jpeg({ quality: 92, chromaSubsampling: '4:4:4' })).toBuffer();
  }
  let binarySize = 0;
  for (const [i, view] of gltf.bufferViews.entries()) {
    view.byteOffset = binarySize;
    view.byteLength = content[i].length;
    binarySize += align(view.byteLength);
  }
  gltf.buffers[0].byteLength = binarySize;
  const json = Buffer.from(JSON.stringify(gltf));
  const paddedJson = align(json.length);
  const buffer = Buffer.alloc(28 + paddedJson + binarySize);
  source.copy(buffer, 0, 0, 8);
  buffer.writeUInt32LE(buffer.length, 8);
  buffer.writeUInt32LE(paddedJson, 12);
  buffer.writeUInt32LE(jsonType, 16);
  buffer.fill(0x20, 20, 20 + paddedJson);
  json.copy(buffer, 20);
  buffer.writeUInt32LE(binarySize, 20 + paddedJson);
  buffer.writeUInt32LE(binType, 24 + paddedJson);
  for (const [i, view] of gltf.bufferViews.entries()) content[i].copy(buffer, 28 + paddedJson + view.byteOffset);
  console.log(`Resident VRM (web): ${source.length} → ${buffer.length} bytes`);
  return buffer;
}
