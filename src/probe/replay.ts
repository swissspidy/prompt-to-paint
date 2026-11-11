import type { Page } from 'playwright';
import type { Entity } from '../types.ts';
import type { PrefixMilestones } from '../report/writes.ts';
import { OBSERVE, type PageObservation } from './prober.ts';
import { classify } from './classify.ts';
import { entityCoverage } from './entities.ts';

/**
 * Render a document as a growing prefix of its own bytes.
 *
 * This is what a browser would have shown had the file been streamed to disk
 * while the model was still writing it: the first 1% of the bytes, then the
 * first 2%, and so on. Each prefix is observed with the same in-page script and
 * the same classifier a live run uses, so "on screen" means here what it means
 * everywhere else in the harness.
 *
 * One deliberate difference. A live frame also counts as a render when its
 * pixels carry ink and it has no text, which is how an image-only hero avoids
 * being called blank. Here that would fire on half a stylesheet: a `body`
 * background that has arrived tints an otherwise empty page. A tinted empty
 * page is nothing to react to, so ink is left out and a prefix renders when it
 * shows text or media.
 */
export async function replayPrefixes(
  page: Page,
  html: string,
  entities: Entity[],
  reviewableThreshold: number,
  steps = 100,
): Promise<PrefixMilestones> {
  const bytes = Buffer.from(html, 'utf8');
  const coverageAt: number[] = [];
  const renders: boolean[] = [];
  for (let i = 1; i <= steps; i++) {
    const prefix = bytes.subarray(0, Math.round((bytes.length * i) / steps)).toString('utf8');
    await page.setContent(prefix, { waitUntil: 'load' });
    const o = (await page.evaluate(OBSERVE)) as PageObservation;
    const cls = classify({
      reachable: true,
      httpStatus: 200,
      text: o.text,
      overlayHit: o.overlayHit,
      mediaBoxes: o.mediaBoxes,
      inkRatio: 0,
    });
    const rendered = cls.class === 'render';
    renders.push(rendered);
    coverageAt.push(rendered ? entityCoverage(o.text, entities).coverage : 0);
  }
  const final = coverageAt[steps - 1] ?? 0;
  const first = (hit: (i: number) => boolean): number | null => {
    for (let i = 0; i < steps; i++) if (hit(i)) return (i + 1) / steps;
    return null;
  };
  return {
    steps,
    render: first((i) => renders[i]!),
    reviewable: first((i) => coverageAt[i]! >= reviewableThreshold),
    // Against the finished page, not against 1.0: a page that never shows one
    // of the brief's entities is still complete when its last byte has arrived.
    complete: first((i) => renders[i]! && coverageAt[i]! >= final - 1e-9),
  };
}
