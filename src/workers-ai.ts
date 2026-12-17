/**
 * Workaround for duplicated output from Llama 3.3 on Workers AI.
 *
 * Each streamed chunk carries the same content twice: in Workers AI's native
 * fields (`response`, `tool_calls`) and in the OpenAI-style `choices[].delta`.
 * workers-ai-provider (seen in 3.3.1 and 4.0.1) emits both, so text is doubled
 * ("II can can") and tool arguments become invalid JSON. We drop the native
 * copy before the provider sees it. Remove this file once that is fixed.
 */
export function withoutDuplicateChunks(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "run") return value.bind(target);

      return async (...args: unknown[]) => {
        const output: unknown = await value.apply(target, args);
        return output instanceof ReadableStream
          ? dropNativeCopies(output)
          : output;
      };
    }
  });
}

function dropNativeCopies(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        // Network chunks can end mid-line, so keep the unfinished tail
        buffer += decoder.decode(bytes, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          controller.enqueue(encoder.encode(`${cleanLine(line)}\n`));
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) controller.enqueue(encoder.encode(cleanLine(buffer)));
      }
    })
  );
}

function cleanLine(line: string): string {
  if (!line.startsWith("data: {")) return line;
  try {
    const chunk = JSON.parse(line.slice("data: ".length));
    // Only drop the native fields when the OpenAI-style copy is present
    if (!chunk.choices?.[0]?.delta) return line;
    delete chunk.response;
    delete chunk.tool_calls;
    return `data: ${JSON.stringify(chunk)}`;
  } catch {
    return line;
  }
}
