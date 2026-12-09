/**
 * Component: Search Filter Panel Tests
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import React, { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SearchFilterPanel } from '@/components/search/SearchFilterPanel';
import type { SearchFilters } from '@/lib/utils/search-filters';

function Harness({ initial }: { initial: SearchFilters }) {
  const [value, setValue] = useState<SearchFilters>(initial);
  return (
    <>
      <SearchFilterPanel value={value} onChange={setValue} />
      <output data-testid="value">{JSON.stringify(value)}</output>
    </>
  );
}

describe('SearchFilterPanel', () => {
  it('starts open when a filter already has a value', () => {
    render(<Harness initial={{ narrator: 'Ray Porter' }} />);

    expect(screen.getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Narrator')).toBeVisible();
    expect(screen.getByLabelText('Narrator')).toHaveValue('Ray Porter');
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeVisible();
  });

  it('starts collapsed when every filter is blank', () => {
    render(<Harness initial={{ title: '   ' }} />);

    expect(screen.getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('each field reports its own value and keeps the others', () => {
    render(<Harness initial={{ author: 'Andy Weir' }} />);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Project' } });

    expect(JSON.parse(screen.getByTestId('value').textContent || '{}')).toEqual({ author: 'Andy Weir', title: 'Project' });
  });

  it('Clear filters reports an empty value and the panel stays open', () => {
    render(<Harness initial={{ author: 'Andy Weir', title: 'Project' }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    expect(JSON.parse(screen.getByTestId('value').textContent || '{}')).toEqual({});
    expect(screen.getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Author')).toHaveValue('');
  });
});
