import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const { phase, run, url } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const baseline = phase === 'standalone-before';
const evidence = join(run, 'evidence');
const browser = await chromium.launch({
  executablePath: process.env.VERIFY_BROWSER || undefined,
});
const observations = [];
try {
  for (const touch of [false, true]) {
    const layout = touch ? 'mobile' : 'desktop';
    const context = await browser.newContext({
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      hasTouch: touch,
    });
    const page = await context.newPage();
    try {
      page.setDefaultTimeout(10000);
      await page.goto(url);
      if (touch) await page.getByRole('button', { name: /^Your work/ }).click();
      const search = async (query) => {
        const field = page.getByRole('searchbox', { name: 'Search work' });
        if (!(await field.count()))
          await page.getByRole('button', { name: 'Search work', exact: true }).click();
        await field.fill(query);
      };

      await search('orchard');
      if (baseline) {
        await page.getByText('No matching work', { exact: false }).waitFor();
        await page.screenshot({ path: join(evidence, `${layout}-missing.png`) });
        observations.push({ layout, missingStandaloneResult: true });
        continue;
      }

      await page.getByRole('button', { name: /orchard preference/ }).click();
      const open = page.locator('[data-human-queue] #neo-ref-question-search-open');
      await open.getByText('Review the orchard preference').waitFor();
      await open.getByRole('button', { name: 'Confirm' }).waitFor();
      assert.equal(await page.getByRole('searchbox').count(), 0);
      await page.screenshot({ path: join(evidence, `${layout}-open.png`) });

      await search('Amber cipher');
      await page.getByRole('button', { name: /Amber answer cipher/i }).click();
      const answered = page.getByRole('dialog', { name: 'Answered' });
      await answered.getByText('Previously answered preference', { exact: true }).waitFor();
      await answered.getByText('Amber answer cipher', { exact: true }).waitFor();
      assert.equal(await answered.getByRole('button', { name: 'Confirm' }).count(), 0);
      await page.screenshot({ path: join(evidence, `${layout}-answered.png`), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await answered.waitFor({ state: 'hidden' });

      const name = touch ? 'sunrise' : 'sunset';
      await search(name);
      const result = page.getByRole('button', { name: new RegExp(`${name} preference`) });
      await result.waitFor();
      const retired = await context.request.post(new URL(`/__verify-retire-search-card?case=${name}`, url).href);
      assert.equal(retired.status(), 204);
      await result.click();
      const dialog = page.getByRole('dialog', { name: 'No longer needed' });
      await dialog.getByText(`Review the ${name} preference`, { exact: true }).waitFor();
      await dialog.getByText('Preference superseded', { exact: true }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Confirm' }).count(), 0);
      await page.screenshot({ path: join(evidence, `${layout}-retired.png`), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });

      await search('Needle ask');
      const matter = page.locator('[data-ask="ask-match"]');
      await matter.getByRole('heading', { name: 'Needle ask' }).waitFor();
      await matter.getByRole('button', { name: 'Matter actions' }).waitFor();
      observations.push({
        layout,
        openInInbox: true,
        answeredByText: true,
        retiredAfterSearch: true,
        attachedMatter: true,
      });
    } catch (error) {
      await page.screenshot({ path: join(evidence, `${layout}-failure.png`) });
      writeFileSync(join(evidence, `${layout}-failure.txt`), await page.locator('body').innerText());
      throw error;
    } finally {
      await context.close();
    }
  }
  writeFileSync(
    join(evidence, 'browser.json'),
    JSON.stringify({ phase, baselineReproduced: baseline, passed: !baseline, observations }, null, 2)
  );
} finally {
  await browser.close();
}
