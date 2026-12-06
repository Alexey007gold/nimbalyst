import { describe, expect, it, vi } from 'vitest';
import { applyRemotePromptOptions, type PromptOptionsSession } from '../mobilePromptOptions';

function makeDeps(session: PromptOptionsSession | null = { provider: 'claude-code', model: 'claude-code:sonnet', mode: 'agent', metadata: {} }) {
  return {
    getSession: vi.fn(async () => session),
    setModel: vi.fn(async () => {}),
    setMode: vi.fn(async () => {}),
    setMetadata: vi.fn(async () => {}),
    logWarn: vi.fn(),
  };
}

describe('applyRemotePromptOptions', () => {
  it('applies a changed model, mode, effort and thinking mode to the session', async () => {
    const deps = makeDeps();

    const applied = await applyRemotePromptOptions(deps, 's1', {
      model: 'claude-code:opus',
      mode: 'planning',
      effortLevel: 'xhigh',
      thinkingMode: 'disabled',
    });

    expect(deps.setModel).toHaveBeenCalledWith('s1', 'claude-code:opus', 'claude-code');
    expect(deps.setMode).toHaveBeenCalledWith('s1', 'planning');
    expect(deps.setMetadata).toHaveBeenCalledWith('s1', { effortLevel: 'xhigh', thinkingMode: 'disabled' });
    expect(applied).toEqual({ model: 'claude-code:opus', mode: 'planning', effortLevel: 'xhigh', thinkingMode: 'disabled' });
  });

  it('writes nothing for values the session already has', async () => {
    const deps = makeDeps({
      provider: 'claude-code',
      model: 'claude-code:opus',
      mode: 'planning',
      metadata: { effortLevel: 'high', thinkingMode: 'enabled' },
    });

    const applied = await applyRemotePromptOptions(deps, 's1', {
      model: 'claude-code:opus',
      mode: 'planning',
      effortLevel: 'high',
      thinkingMode: 'enabled',
    });

    expect(applied).toEqual({});
    expect(deps.setModel).not.toHaveBeenCalled();
    expect(deps.setMode).not.toHaveBeenCalled();
    expect(deps.setMetadata).not.toHaveBeenCalled();
  });

  it('keeps the provider: a model from another provider is refused and the rest still applies', async () => {
    const deps = makeDeps();

    const applied = await applyRemotePromptOptions(deps, 's1', { model: 'openai-codex:gpt-5', effortLevel: 'low' });

    expect(deps.setModel).not.toHaveBeenCalled();
    expect(deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('openai-codex:gpt-5'));
    expect(applied).toEqual({ effortLevel: 'low' });
  });

  it.each([
    ['a non-object', 'opus'],
    ['null', null],
    ['an array', ['opus']],
  ])('ignores %s options', async (_label, options) => {
    const deps = makeDeps();
    expect(await applyRemotePromptOptions(deps, 's1', options)).toEqual({});
    expect(deps.getSession).not.toHaveBeenCalled();
  });

  it('ignores values the host does not know', async () => {
    const deps = makeDeps();

    const applied = await applyRemotePromptOptions(deps, 's1', {
      model: 7,
      mode: 'yolo',
      effortLevel: 'turbo',
      thinkingMode: 'maybe',
    });

    expect(applied).toEqual({});
    expect(deps.setModel).not.toHaveBeenCalled();
    expect(deps.setMode).not.toHaveBeenCalled();
    expect(deps.setMetadata).not.toHaveBeenCalled();
  });

  it('clamps an effort level the model does not accept down to its ceiling', async () => {
    const deps = makeDeps();

    const applied = await applyRemotePromptOptions(deps, 's1', { effortLevel: 'ultra' });

    expect(applied.effortLevel).toBe('max');
    expect(deps.setMetadata).toHaveBeenCalledWith('s1', { effortLevel: 'max' });
  });

  it('clamps against the model it is switching to, not the one it leaves', async () => {
    const deps = makeDeps({ provider: 'openai-codex', model: 'openai-codex:gpt-6.2-sol', mode: 'agent', metadata: {} });

    const applied = await applyRemotePromptOptions(deps, 's1', { model: 'openai-codex:gpt-5.5', effortLevel: 'ultra' });

    expect(applied).toEqual({ model: 'openai-codex:gpt-5.5', effortLevel: 'xhigh' });
    expect(deps.setMetadata).toHaveBeenCalledWith('s1', { effortLevel: 'xhigh' });
  });

  it('does nothing for a session this desktop does not have', async () => {
    const deps = makeDeps(null);
    expect(await applyRemotePromptOptions(deps, 's1', { effortLevel: 'low' })).toEqual({});
    expect(deps.setMetadata).not.toHaveBeenCalled();
  });

  it('survives a failing write and still applies the other fields', async () => {
    const deps = makeDeps();
    deps.setModel = vi.fn(async () => {
      throw new Error('provider switch blocked');
    });

    const applied = await applyRemotePromptOptions(deps, 's1', { model: 'claude-code:opus', thinkingMode: 'disabled' });

    expect(deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('provider switch blocked'));
    expect(applied).toEqual({ thinkingMode: 'disabled' });
  });
});
