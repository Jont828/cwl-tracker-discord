import { describe, expect, it } from 'vitest';
import { FSI, isolateName, PDI, stripIsolates } from '../../src/core/text';

describe('isolateName (bidi isolation of names inside sentences)', () => {
  it('wraps a name in FIRST STRONG ISOLATE … POP DIRECTIONAL ISOLATE, one UTF-16 unit each', () => {
    expect(FSI).toBe('⁨');
    expect(PDI).toBe('⁩');
    expect(isolateName('Lord Thanatos')).toBe('⁨Lord Thanatos⁩');
    expect(isolateName('عاشق بلا حبيب')).toBe('⁨عاشق بلا حبيب⁩');
    expect(isolateName('عاشق بلا حبيب').length).toBe('عاشق بلا حبيب'.length + 2);
  });

  it('is idempotent, leaves empty names empty and keeps the pair balanced', () => {
    const once = isolateName('Ikkyo');
    expect(isolateName(once)).toBe(once);
    expect(isolateName('')).toBe('');
    // A stray PDI inside a name can't close the isolate early; an override inside it is closed by the PDI.
    expect(isolateName('a⁩b')).toBe('⁨ab⁩');
    expect(isolateName('⁩')).toBe('');
    expect(isolateName('‮evil')).toBe('⁨‮evil⁩');
  });

  it('stripIsolates gives back the plain text', () => {
    const s = `58★ clear of 7th (${isolateName('عاشق بلا حبيب')}, demotion zone)`;
    expect(stripIsolates(s)).toBe('58★ clear of 7th (عاشق بلا حبيب, demotion zone)');
  });
});
