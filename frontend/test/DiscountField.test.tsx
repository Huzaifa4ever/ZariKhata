import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiscountField, emptyDiscount, type DiscountState } from '../src/components/DiscountField';

/**
 * The rendering half of the suite.
 *
 * The pure functions are covered elsewhere; what this checks is that the
 * figures actually reach the screen, because the bug that shipped was not
 * arithmetic - it was a totals block that computed correctly and then
 * displayed the deduction twice. Only rendering catches that.
 */

/** The component is controlled, so the test holds the state the page would. */
function Harness({ subtotal = 10000, initial = emptyDiscount }: { subtotal?: number; initial?: DiscountState }) {
  const [discount, setDiscount] = useState<DiscountState>(initial);
  return <DiscountField subtotal={subtotal} discount={discount} onChange={setDiscount} />;
}

describe('the discount field on screen', () => {
  it('shows the subtotal untouched before anything is typed', () => {
    render(<Harness />);
    expect(screen.getByText(/No discount\. Total/)).toHaveTextContent('Rs 10,000.00');
  });

  it('works the percentage out as it is typed', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(screen.getByLabelText('Invoice discount'), '10');

    // Both halves of the sentence a shopkeeper reads back to the customer.
    expect(screen.getByText(/10% of/)).toBeInTheDocument();
    expect(screen.getByText('Rs 1,000.00')).toBeInTheDocument();
    expect(screen.getByText('Rs 9,000.00')).toBeInTheDocument();
  });

  it('switches between percent and a flat amount', async () => {
    const user = userEvent.setup();
    render(<Harness initial={{ mode: 'PERCENT', value: '500' }} />);

    // 500% is nonsense and the field says so.
    expect(screen.getByText('A discount cannot be more than 100%.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Amount' }));

    // The same 500 now means five hundred rupees, and is perfectly valid.
    expect(screen.queryByText('A discount cannot be more than 100%.')).not.toBeInTheDocument();
    expect(screen.getByText('Rs 9,500.00')).toBeInTheDocument();
  });

  it('warns when a flat amount is larger than the goods', async () => {
    const user = userEvent.setup();
    render(<Harness subtotal={1000} initial={{ mode: 'AMOUNT', value: '' }} />);

    await user.type(screen.getByLabelText('Invoice discount'), '5000');

    expect(screen.getByText('That is more than the goods come to.')).toBeInTheDocument();
  });

  it('never shows a negative total', async () => {
    const user = userEvent.setup();
    render(<Harness subtotal={1000} initial={{ mode: 'AMOUNT', value: '' }} />);

    await user.type(screen.getByLabelText('Invoice discount'), '5000');

    expect(screen.queryByText(/Rs -/)).not.toBeInTheDocument();
  });

  it('reports what was typed back to the page that owns it', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<DiscountField subtotal={10000} discount={emptyDiscount} onChange={onChange} />);

    await user.click(screen.getByRole('button', { name: 'Amount' }));

    expect(onChange).toHaveBeenCalledWith({ mode: 'AMOUNT', value: '' });
  });

  it('rounds a decimal percentage on screen the way the books will store it', async () => {
    const user = userEvent.setup();
    render(<Harness subtotal={6993} initial={{ mode: 'PERCENT', value: '' }} />);

    await user.type(screen.getByLabelText('Invoice discount'), '2.5');

    expect(screen.getByText('Rs 174.83')).toBeInTheDocument();
    expect(screen.getByText('Rs 6,818.17')).toBeInTheDocument();
  });
});
