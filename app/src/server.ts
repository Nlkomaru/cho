import handler from "@tanstack/react-start/server-entry";

import type { ApiBindings } from "./api";
import { protectedResourceMetadata } from "./api/mcp-oauth";
import { handleImageOptimizeQueue, type ImageOptimizeMessage } from "./services/image-optimizer";

export default {
  fetch(request: Request) {
    return protectedResourceMetadata(request) ?? handler.fetch(request);
  },
  async queue(batch: MessageBatch<ImageOptimizeMessage>, env: ApiBindings) {
    await handleImageOptimizeQueue(batch, env);
  },
};
