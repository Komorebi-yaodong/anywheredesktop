// Keep the agent editor and conversation renderer in sync for unset values.
export function resolvePromptBackground(prompt) {
  return {
    backgroundOpacity: prompt?.backgroundOpacity ?? 1,
    backgroundBlur: prompt?.backgroundBlur ?? 0
  }
}
