import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { createTestEpub, type GeneratedEpubFixture } from './helpers/epub-fixture';

const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const testUser = {
  name: `E2E Reader ${runId}`,
  email: `e2e-${runId}@example.com`,
  password: 'Password123!',
};

test.describe.serial('Chapter E2E Happy Flows', () => {
  let context: BrowserContext;
  let page: Page;
  let epub: GeneratedEpubFixture;
  let bookId: string;
  const pageErrors: string[] = [];

  test.beforeAll(async ({ browser }) => {
    epub = createTestEpub(runId);
    context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });

    // Instrument AudioContext.createBufferSource to track active audio streams
    // and ensure +15s seeking never spawns overlapping simultaneous streams.
    await context.addInitScript(() => {
      const tracker = {
        createdCount: 0,
        activeSources: new Set<object>(),
        maxConcurrentActive: 0,
      };
      (window as unknown as Record<string, unknown>).__audioStreamTracker = tracker;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;

      const origCreateBufferSource = AudioCtx.prototype.createBufferSource;
      AudioCtx.prototype.createBufferSource = function (...args: []) {
        const source = origCreateBufferSource.apply(this, args);
        tracker.createdCount += 1;

        const origStart = source.start.bind(source);
        const origStop = source.stop.bind(source);

        source.start = ((when?: number, offset?: number, duration?: number) => {
          const ctxTime = this.currentTime;
          // Only count immediately-playing sources (not future gapless pre-scheduled chunks)
          const startsNow = when === undefined || when <= ctxTime + 0.05;
          if (startsNow) {
            tracker.activeSources.add(source);
            if (tracker.activeSources.size > tracker.maxConcurrentActive) {
              tracker.maxConcurrentActive = tracker.activeSources.size;
            }
          }
          source.addEventListener('ended', () => {
            tracker.activeSources.delete(source);
          });
          return origStart(when, offset, duration);
        }) as typeof source.start;

        source.stop = ((when?: number) => {
          tracker.activeSources.delete(source);
          return origStop(when);
        }) as typeof source.stop;

        return source;
      };
    });

    page = await context.newPage();
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test('1. Auth & Library: register fresh user and verify navigation tabs', async () => {
    await page.goto('/register');

    await page.getByPlaceholder('Name (optional)').fill(testUser.name);
    await page.getByPlaceholder('Email').fill(testUser.email);
    await page.getByPlaceholder('Password (min 6 characters)').fill(testUser.password);
    await page.getByRole('button', { name: 'Create account' }).click();

    await expect(page).toHaveURL(/\/library/, { timeout: 20_000 });

    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: /Library/i })).toBeVisible();
    await expect(nav.getByRole('link', { name: /Audio Progress/i })).toBeVisible();
    await expect(nav.getByRole('link', { name: /Notifications/i })).toBeVisible();
    await expect(nav.getByRole('link', { name: /Settings/i })).toBeVisible();
  });

  test('2. Settings (Provider-Agnostic): no Kokoro mentions, provider status/voices & dynamic config render', async () => {
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await nav.getByRole('link', { name: /Settings/i }).click();
    await expect(page).toHaveURL(/\/settings/);

    // Wait for TTS section & providers to finish loading
    await expect(page.getByRole('heading', { name: 'Text-to-Speech' })).toBeVisible();
    await expect(page.getByText('Loading voices...')).toBeHidden({ timeout: 20_000 });

    // Zero mentions of "Kokoro" anywhere on the Settings page
    const bodyText = await page.locator('body').innerText();
    expect(bodyText.toLowerCase()).not.toContain('kokoro');
    const htmlContent = await page.content();
    expect(htmlContent.toLowerCase()).not.toContain('kokoro');

    // Provider status badge (Online / Offline)
    await expect(page.getByText(/:\s*(Online|Offline)/)).toBeVisible();

    // Voice label and selector (or empty-voices notice if offline)
    await expect(page.getByText('Voice', { exact: true })).toBeVisible();

    // Test Voice button renders cleanly
    await expect(page.getByRole('button', { name: /Test Voice/i })).toBeVisible();

    // Verify dynamic provider config controls (e.g. Speed slider or other schema fields) if present
    // At minimum, Account, Text-to-Speech, Reading, and About sections must render cleanly
    await expect(page.getByRole('heading', { name: 'Account' })).toBeVisible();
    await expect(page.getByText(testUser.email)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Reading' })).toBeVisible();
  });

  test('3. Upload EPUB & Book Open No-Audio Prompt', async () => {
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await nav.getByRole('link', { name: /Library/i }).click();
    await expect(page).toHaveURL(/\/library/);

    // Upload the programmatically generated 2-chapter EPUB via the file input
    const fileInput = page.locator('input[type="file"][accept=".epub"]').first();
    await fileInput.setInputFiles({
      name: epub.filename,
      mimeType: 'application/epub+zip',
      buffer: epub.buffer,
    });

    // Wait for the book card to appear on the bookshelf
    const bookHeading = page.getByRole('heading', { name: epub.title }).first();
    await expect(bookHeading).toBeVisible({ timeout: 30_000 });

    // Open the uploaded book in the reader
    await bookHeading.click();
    await expect(page).toHaveURL(/\/reader\/[^/?#]+/, { timeout: 20_000 });

    const urlMatch = page.url().match(/\/reader\/([^/?#]+)/);
    expect(urlMatch).not.toBeNull();
    bookId = urlMatch![1];

    // Verify chapter 1 content is readable immediately
    await expect(page.getByText(epub.chapters[0].snippet)).toBeVisible({ timeout: 20_000 });

    // Verify the "No audio generated" pop-up appears
    await expect(page.getByRole('heading', { name: 'Generate Audio?' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByText(/No audio has been generated for this book yet/i)
    ).toBeVisible();
  });

  test('4. Async Chapter Audio Generation Flow & Audio Progress', async () => {
    test.setTimeout(210_000);
    // Click "Yes, select chapters" in the no-audio prompt modal
    await page.getByRole('button', { name: /Yes, select chapters/i }).click();

    // Verify Chapter Selection modal opens with all chapters selected by default
    await expect(
      page.getByRole('heading', { name: 'Select Chapters to Generate' })
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('2 of 2 readable chapters selected')).toBeVisible();

    // Confirm generation
    const generateBtn = page.getByRole('button', { name: /Generate Audio \(2\)/i });
    await expect(generateBtn).toBeEnabled();
    await generateBtn.click();

    // Verify toast banner with link to Audio Progress appears
    await expect(page.getByText(/Queued audio generation for 2 chapters/i)).toBeVisible({
      timeout: 15_000,
    });

    // Navigate to /audio-progress via the toast link
    const toastProgressLink = page.getByRole('link', { name: 'Audio Progress' }).last();
    await toastProgressLink.click();
    await expect(page).toHaveURL(/\/audio-progress/, { timeout: 15_000 });

    // Verify per-chapter jobs for our book appear
    const bookJobLinks = page.getByRole('link', { name: epub.title });
    await expect(bookJobLinks.first()).toBeVisible({ timeout: 20_000 });
    expect(await bookJobLinks.count()).toBeGreaterThanOrEqual(2);

    // Wait for at least one chapter job to reach "Done" (resilient to mock or Qwen3 TTS latency)
    await expect
      .poll(
        async () => {
          // Click "Done" filter or inspect job status badges on the page
          const doneCountText = await page
            .getByRole('button', { name: /^Done\s*\d+$/i })
            .innerText();
          const match = doneCountText.match(/(\d+)/);
          return match ? Number(match[1]) : 0;
        },
        {
          message: 'Expected at least one chapter audio job to reach Done status',
          timeout: 180_000,
          intervals: [1000, 2000, 3000],
        }
      )
      .toBeGreaterThanOrEqual(1);
  });

  test('5. Notifications Tab: completion notification, mark-as-read, and link back to reader', async () => {
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await nav.getByRole('link', { name: /Notifications/i }).click();
    await expect(page).toHaveURL(/\/notifications/);

    await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible();

    // Wait for at least one completion notification referencing our book to appear
    const notificationText = page.getByText(epub.title).first();
    await expect(notificationText).toBeVisible({ timeout: 30_000 });

    // Verify "Mark as read" works if there is an unread notification
    const markReadBtn = page.getByRole('button', { name: 'Mark as read' }).first();
    if (await markReadBtn.isVisible()) {
      const initialCount = await page.getByRole('button', { name: 'Mark as read' }).count();
      await markReadBtn.click();
      await expect
        .poll(async () => page.getByRole('button', { name: 'Mark as read' }).count(), {
          timeout: 10_000,
        })
        .toBeLessThan(initialCount);
    }

    // Verify "Open in Reader" link navigates back to the reader for our book
    const openInReaderLink = page.getByRole('link', { name: /Open in Reader/i }).first();
    await expect(openInReaderLink).toBeVisible();
    await openInReaderLink.click();

    await expect(page).toHaveURL(new RegExp(`/reader/${bookId}`), { timeout: 15_000 });
  });

  test('6. Reader & Audio Playback: Listen mode, spoken-text highlighting, and +15s seek', async () => {
    // Ensure we are on a chapter with generated audio (Ch 1 or deep-linked chapter from Notifications)
    await expect(page.locator('article.reader-content')).toBeVisible({ timeout: 15_000 });

    // Switch from Reading mode to Listening mode
    const listenTab = page.getByRole('tab', { name: /Listen/i });
    await expect(listenTab).toBeVisible({ timeout: 15_000 });
    await expect(listenTab).toBeEnabled({ timeout: 15_000 });
    await listenTab.click();

    // AudioPlayer controls should appear
    const playBtn = page.getByRole('button', { name: /^Play$/i });
    const skipForwardBtn = page.getByRole('button', { name: 'Skip forward 15 seconds' });
    const skipBackBtn = page.getByRole('button', { name: 'Skip back 15 seconds' });

    await expect(skipForwardBtn).toBeVisible({ timeout: 15_000 });
    await expect(skipBackBtn).toBeVisible();

    // Reset stream tracker right before starting playback
    await page.evaluate(() => {
      const tracker = (window as unknown as Record<string, any>).__audioStreamTracker;
      if (tracker) {
        tracker.createdCount = 0;
        tracker.activeSources.clear();
        tracker.maxConcurrentActive = 0;
      }
    });

    // Spoken-text highlighting renders in listening mode
    const activeHighlight = page.locator('mark[data-active-sentence="true"]');
    await expect(activeHighlight).toBeVisible({ timeout: 15_000 });

    // Start playback
    if (await playBtn.isVisible()) {
      await expect(playBtn).toBeEnabled({ timeout: 15_000 });
      await playBtn.click();
    }

    // Wait briefly for audio buffer decode & playback start
    await page.waitForTimeout(800);

    // Click +15s seek (and a second time) to verify no errors & no overlapping streams
    await skipForwardBtn.click();
    await page.waitForTimeout(300);
    await skipForwardBtn.click();
    await page.waitForTimeout(500);

    // Verify no overlapping audio streams were spawned
    const streamStats = await page.evaluate(() => {
      const tracker = (window as unknown as Record<string, any>).__audioStreamTracker;
      return {
        maxConcurrentActive: tracker?.maxConcurrentActive ?? 0,
        activeNow: tracker?.activeSources?.size ?? 0,
      };
    });

    expect(streamStats.maxConcurrentActive).toBeLessThanOrEqual(1);
    expect(streamStats.activeNow).toBeLessThanOrEqual(1);

    // Pause if still playing, then switch back to Reading mode cleanly
    const pauseBtn = page.getByRole('button', { name: /^Pause$/i });
    if (await pauseBtn.isVisible()) {
      await pauseBtn.click();
    }

    const readTab = page.getByRole('tab', { name: /Read/i });
    await readTab.click();
    await expect(page.getByRole('button', { name: 'Next chapter' })).toBeVisible({
      timeout: 10_000,
    });

    // Assert zero uncaught page errors throughout the entire E2E flow
    expect(pageErrors).toEqual([]);
  });
});
