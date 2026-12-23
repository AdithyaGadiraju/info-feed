import type { StorySource, StoryWithLink, Verification } from '../db/types';
import { validateVerdict } from './schema';

export interface Check {
  story: StoryWithLink;
  sources: StorySource[];
  mode: 'full' | 'routine' | 'source';
  primary?: StorySource;
}

const contradictory = /\b(?:den(?:y|ies|ied|ial)|retract\w*|correction|disput\w*|unconfirmed|clarifi\w*|refut\w*|debunk\w*)\b/i;
const measured = /[%$£€]|\d\s*[x×]\b|\b(?:speedups?|faster|outperform\w*|accuracy|latency|beats?|slower|benchmark results?)\b/i;
const consequential = /\b(?:rumou?rs?|reportedly|alleg\w*|leak\w*|controvers\w*|layoffs?|laid off|job cuts?|shut(?:s)? down|shutdown|acqui\w*|merger|funding|revenue|profit\w*|lawsuit|su(?:es|ed|ing)|regulat\w*|policy|ban\w*|licen[cs]\w*|terms|security|exploit\w*|vulnerab\w*|breach\w*|safety|benchmark\w*|performance|compared|prices?|pricing|deadlines?|prizes?|eligibility)\b/i;
const routine = /\b(?:releases?|released|launch(?:es|ed)?|announces?|adds?|supports?|guides?|tutorials?|changelog|docs|introduces?|ships?|plugin|add-on|workflow|readme|model card|tools?|v\d+\.\d+)\b/i;

// These are candidates only. A matching domain by itself proves nothing.
function primaryCandidate(source: StorySource): boolean {
  if ((source.body?.trim().length ?? 0) < 300) return false;
  try {
    const { protocol, hostname, pathname } = new URL(source.url);
    if (protocol !== 'https:') return false;
    if (hostname === 'github.com') return /^\/[^/]+\/[^/]+(?:\/(?:releases|blob|tree)\/.*)?\/?$/.test(pathname);
    if (hostname === 'huggingface.co') return !/\/(?:discussions|community|papers)\b/.test(pathname);
    return /^(?:(?:docs|developer|platform|blog|code|cloud)\.)?(?:github\.com|claude\.com|anthropic\.com|openai\.com|google\.com|godotengine\.org|unity\.com|unrealengine\.com|blender\.org)$/.test(hostname)
      || /^(?:docs|developer)\./.test(hostname);
  } catch {
    return false;
  }
}

export function planCheck(story: StoryWithLink, sources: StorySource[]): Check {
  // A detail saying "price unknown" is not itself a pricing claim. A claim
  // with figures or contradictory evidence anywhere still merits a full check.
  const claim = [story.title, story.summaryShort].join(' ');
  const text = claim + ' ' + (story.summaryDetail ?? '');
  const risky = ['markets', 'events', 'betting'].includes(story.lane) || !!story.verification ||
    consequential.test(claim) || measured.test(text) || contradictory.test(text) ||
    sources.some(s => contradictory.test(s.title + ' ' + (s.body ?? '')) || consequential.test(s.title));
  const documentedTool = ['ai_gamedev', 'ai_dev', 'gamedev'].includes(story.lane)
    && sources.some(s => s.source === 'github' || s.source === 'huggingface');
  if (risky || !(documentedTool || routine.test(claim))) return { story, sources, mode: 'full' };
  const primary = sources.find(primaryCandidate);
  return { story, sources, mode: primary ? 'source' : 'routine', primary };
}

type Answer = Record<string, unknown>;
type VerdictInput = Omit<Verification, 'checkedAt'>;

export function sourceVerdict(primary: StorySource, answer?: Answer): VerdictInput | undefined {
  const quote = typeof answer?.quote === 'string' ? answer.quote.trim() : '';
  if (quote.length < 24 || !primary.body?.includes(quote)) return;
  const result = validateVerdict({ verdict: 'confirmed', note: answer?.note, sources: [primary] });
  if (result.ok && result.value.sources.length) return { ...result.value, method: 'source' };
}

export function webVerdict(answer?: Answer): VerdictInput | undefined {
  const result = validateVerdict(answer);
  if (!result.ok) return;
  const { verdict, sources } = result.value;
  if (verdict === 'confirmed' && !sources.length) return;
  const hosts = new Set(sources.map(s => new URL(s.url).hostname.replace(/^www\./, '')));
  const independent = verdict === 'confirmed' && answer?.independent === true && hosts.size >= 2;
  return { ...result.value, method: independent ? 'independent' : 'web' };
}
