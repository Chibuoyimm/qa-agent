import type { Locator, Page } from 'playwright';
import type { Step } from './contract.js';

// An alert may contain the message directly or alongside a title and a
// changing reference number. Its accessible name is often empty.
export function alertMessage(page: Page, text: string): Locator {
  const alerts = page.getByRole('alert');
  const exact = page.getByText(text, { exact: true });
  return alerts.and(exact).or(alerts.getByText(text, { exact: true })).filter({ visible: true });
}

// Exact matching and Playwright strictness prevent choosing an arbitrary duplicate.
export function stepLocator(page: Page, step: Pick<Step, 'test_id' | 'locator'>, row?: Locator): Locator {
  if (step.locator?.within_account && !row) throw new Error('Expected an isolated account row');
  if (step.locator?.within_navigation)
    return page.getByRole('navigation', {name:step.locator.within_navigation,exact:true})
      .getByRole('link', {name:step.locator.name!,exact:true});
  const root = row ?? (step.locator?.within_dialog ? page.getByRole('dialog', {name:step.locator.within_dialog, exact:true}) : page);
  if (step.locator?.label) return root.getByLabel(step.locator.label, { exact: true });
  if (step.locator?.role) return root.getByRole(step.locator.role, { name: step.locator.name!, exact: true });
  return page.getByTestId(step.test_id!);
}
