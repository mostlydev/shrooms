// Select only protocol fields intended as turn content. Do not serialize native frames.
export function turnContent(value: unknown): string | undefined {
  if (typeof value === "string" && value.length) return value;
  if (Array.isArray(value)) {
    const result: string[] = [];
    let used = 0;
    for (const block of value) {
      if (used >= 16 * 1024) break;
      const text = typeof block === "string" ? block : block && typeof block === "object" && block.type === "text" ? block.text : null;
      if (typeof text === "string" && text.length) {
        result.push(text.slice(0, 16 * 1024 + 1 - used));
        used += text.length + 1;
      }
    }
    return result.length ? result.join("\n") : undefined;
  }
  return undefined;
}

export function turnDetail(tool: unknown, content: unknown): { tool?: string; text?: string } | undefined {
  const label = typeof tool === "string" && tool.length ? tool : undefined;
  const text = turnContent(content);
  return label || text ? { ...(label ? { tool: label } : {}), ...(text ? { text } : {}) } : undefined;
}
