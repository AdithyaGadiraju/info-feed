import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import StoryCard from '../../components/StoryCard';
import type { StoryWithCount, Verification } from '../../lib/db/types';

const checkedAt = new Date('2026-12-17T00:00:00Z');

function renderCard(verification: Partial<Verification>, updatedAt = checkedAt) {
  const story: StoryWithCount = {
    id: 1,
    lane: 'ai',
    title: 'A new release',
    summaryShort: 'A new version was released.',
    summaryDetail: null,
    score: 4,
    glossary: [],
    products: [],
    event: null,
    firstSeenAt: updatedAt,
    updatedAt,
    digestedAt: null,
    doneAt: null,
    primaryUrl: null,
    itemCount: 1,
    pick: false,
    verification: {
      verdict: 'confirmed',
      note: 'The release notes were published.',
      sources: [{ title: 'Release notes', url: 'https://example.com/releases' }],
      checkedAt,
      ...verification,
    },
  };
  const markup = renderToStaticMarkup(createElement(StoryCard, { story, defaultExpanded: true }));
  return parseHTML(markup).document;
}

describe('story card verification', () => {
  it.each([
    ['source', 'Source-backed', 'sources already attached'],
    ['web', 'Web-checked', 'pages found in a web search'],
    ['independent', 'Independently verified', 'evidence independent of the original'],
  ] as const)('shows the provenance of a confirmed %s check', (method, label, explanation) => {
    const card = renderCard({ method });
    expect(card.querySelector('.tag-green')?.textContent).toBe(label);
    expect(card.querySelector('.callout-title')?.textContent).toContain(label);
    expect(card.querySelector('.callout')?.textContent).toContain(explanation);
    expect(card.querySelector('.callout a')?.getAttribute('href')).toBe('https://example.com/releases');
  });

  it('retains the existing labels for legacy and negative verdicts', () => {
    expect(renderCard({}).querySelector('.tag-green')?.textContent).toBe('Confirmed');

    const disputed = renderCard({ verdict: 'disputed', method: 'web', note: 'The release was withdrawn.' });
    expect(disputed.querySelector('.tag-red')?.textContent).toBe('Disputed');
    expect(disputed.querySelector('.callout-title')?.textContent).toContain('Fact-check: Disputed');
    expect(disputed.querySelector('.story-head')?.textContent).toContain('The release was withdrawn.');
  });

  it('honors explicit staleness and retains the legacy timestamp fallback', () => {
    const stale = renderCard({ method: 'source', stale: true });
    expect(stale.querySelector('.tag')?.textContent).toBe('Source-backed, outdated');
    expect(stale.querySelector('.tag-green')).toBeNull();
    expect(stale.querySelector('.callout-title')?.textContent).toContain('Source-backed, outdated');

    const later = new Date(checkedAt.getTime() + 1);
    expect(renderCard({}, later).querySelector('.tag')?.textContent).toBe('Confirmed, outdated');
    expect(renderCard({ method: 'web', stale: false }, later).querySelector('.tag-green')?.textContent).toBe('Web-checked');
  });
});
