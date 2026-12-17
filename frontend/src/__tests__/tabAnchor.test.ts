import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { visibleTabRect } from '@/components/tabAnchor';

let slot: HTMLElement;
let oldHitTest: PropertyDescriptor | undefined;
const hit = vi.fn();

beforeEach(() => {
  oldHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
  slot = document.createElement('div');
  document.body.append(slot);
  slot.getBoundingClientRect = () => ({ left: -10, right: 110, top: 20, bottom: 100 }) as DOMRect;
  hit.mockReturnValue(slot);
});

afterEach(() => {
  document.body.replaceChildren();
  if (oldHitTest) Object.defineProperty(document, 'elementFromPoint', oldHitTest);
  else Reflect.deleteProperty(document, 'elementFromPoint');
  hit.mockReset();
});

it('clips a mounted slot and samples only its visible rectangle', () => {
  expect(visibleTabRect(slot, true)).toEqual({ x: 0, y: 20, width: 110, height: 80 });
  expect(hit).toHaveBeenCalledWith(55, 60);
  expect(visibleTabRect(slot, false)).toBeNull();
  slot.remove();
  expect(visibleTabRect(slot, true)).toBeNull();
});

it('hides an anchor that would overlap a host dialog or another view', () => {
  const dialog = document.createElement('section');
  dialog.setAttribute('aria-modal', 'true');
  document.body.append(dialog);
  expect(visibleTabRect(slot, true)).toBeNull();
  dialog.remove();
  hit.mockReturnValue(document.body);
  expect(visibleTabRect(slot, true)).toBeNull();
});
