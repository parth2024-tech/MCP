import path from 'path';
import type { EmbeddingProvider, ModelPinInfo } from '../../types/rag-providers';

const { getRepoRoot } = require('../../utils/ase-home') as { getRepoRoot: (start?: string) => string };

interface PinnedEmbedderModule {
  loadModelPin(): {
    model_id: string;
    revision: string;
    onnx_sha256: string;
    dimensions: number;
    max_position_embeddings: number;
  };
  getPinnedEmbedder(): Promise<{
    embedder: ((
      text: string,
      opts: { pooling: string; normalize: boolean }
    ) => Promise<{ data: Float32Array | number[] }>) & {
      tokenizer: (
        text: string,
        opts: { add_special_tokens: boolean }
      ) => { input_ids: { data: { length: number } } };
    };
    pin: {
      model_id: string;
      revision: string;
      onnx_sha256: string;
      dimensions: number;
      pooling: string;
      normalize: boolean;
    };
  }>;
  embedText(text: string): Promise<Float32Array>;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pinnedEmbedder = require(
  path.join(getRepoRoot(), 'evals', 'routing', 'pinned-embedder')
) as PinnedEmbedderModule;

export async function createPinnedEmbeddingProvider(): Promise<EmbeddingProvider> {
  const { embedder, pin } = await pinnedEmbedder.getPinnedEmbedder();
  const pinMeta = pinnedEmbedder.loadModelPin();

  const modelPin: ModelPinInfo = {
    modelId: pin.model_id,
    revision: pin.revision,
    onnxSha256: pin.onnx_sha256,
    dimensions: pin.dimensions,
    maxWordpieces: 256, // MiniLM-L6-v2 pretrain WordPiece cap per config/model-pins.json
  };

  if (pinMeta.dimensions !== 384) {
    throw new Error(`Unsupported model dimensions ${pinMeta.dimensions}; rag.db expects 384`);
  }

  return {
    pin: modelPin,
    async embed(text: string): Promise<Float32Array> {
      return pinnedEmbedder.embedText(text);
    },
    countWordPieces(text: string): number {
      if (!text) return 0;
      const encoded = embedder.tokenizer(text, { add_special_tokens: false });
      return encoded.input_ids.data.length;
    },
  };
}
