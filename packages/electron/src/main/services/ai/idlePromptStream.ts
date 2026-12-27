export async function* idlePromptStream(): AsyncGenerator<never, void> {
  await new Promise<never>(() => {});
}
