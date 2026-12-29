// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MissionChip, missionText } from '../../src/renderer/autonomy/MissionChip';

afterEach(cleanup);

describe('MissionChip', () => {
  it('counts what ran without a card and what came to the user, and explains itself', () => {
    render(<MissionChip count={{ approved: 12, asked: 1 }} />);
    const chip = screen.getByRole('note');
    expect(chip.textContent).toBe('12 liberados · 1 com você');
    expect(chip.getAttribute('aria-label')).toContain('Aprovação por missão');
    expect(chip.getAttribute('title')).toBe(chip.getAttribute('aria-label'));
  });

  it('uses the singular for one', () => {
    expect(missionText({ approved: 1, asked: 0 })).toBe('1 liberado · 0 com você');
  });
});
