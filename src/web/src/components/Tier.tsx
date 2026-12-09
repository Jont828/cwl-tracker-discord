/** Target-guidance tiers (strategy.targetGuidance). */
import { Badge, type Tone } from './ui';

export type Tier = 'anchor' | 'flex' | 'support' | 'unproven';

export const TIER: Record<Tier, { label: string; tone: Tone; blurb: string; order: number }> = {
  anchor: { label: 'Anchor', tone: 'accent', blurb: 'can be trusted on the hardest same-TH bases', order: 0 },
  flex: { label: 'Flex', tone: 'good', blurb: 'solid on typical same-TH bases', order: 1 },
  support: { label: 'Support', tone: 'warning', blurb: 'best used on easier bases (a lower TH or the bottom of the lineup)', order: 2 },
  unproven: { label: 'Unproven', tone: 'neutral', blurb: 'too little data for a call', order: 3 },
};

export function TierBadge({ tier }: { tier: Tier }) {
  return <Badge tone={TIER[tier].tone}>{TIER[tier].label}</Badge>;
}
