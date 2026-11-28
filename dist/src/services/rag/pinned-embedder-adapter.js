"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createPinnedEmbeddingProvider = createPinnedEmbeddingProvider;
const path_1 = __importDefault(require("path"));
const { getRepoRoot } = require('../../utils/ase-home');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pinnedEmbedder = require(path_1.default.join(getRepoRoot(), 'evals', 'routing', 'pinned-embedder'));
async function createPinnedEmbeddingProvider() {
    const { embedder, pin } = await pinnedEmbedder.getPinnedEmbedder();
    const pinMeta = pinnedEmbedder.loadModelPin();
    const modelPin = {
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
        async embed(text) {
            return pinnedEmbedder.embedText(text);
        },
        countWordPieces(text) {
            if (!text)
                return 0;
            const encoded = embedder.tokenizer(text, { add_special_tokens: false });
            return encoded.input_ids.data.length;
        },
    };
}
