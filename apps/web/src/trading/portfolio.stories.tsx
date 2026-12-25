import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { BalanceStrip, Holdings } from "./portfolio";
import { valuation } from "./account";
import { OrderTicket } from "./order-ticket";

const data = valuation(
  {
    openingBalanceCents: "10000000",
    cashCents: "9850000",
    realizedPnlCents: "0",
    positions: [
      {
        symbol: "AAPL",
        quantity: 10,
        costBasisCents: "150000",
        averagePriceCents: "15000",
        priceCents: "18000",
        quoteUpdatedAt: "2026-12-25T09:00:00Z",
      },
    ],
  },
  [],
);
const meta = {
  title: "Trading/Portfolio",
  component: BalanceStrip,
  args: { data },
} satisfies Meta<typeof BalanceStrip>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Summary: Story = {};
export const Positions: Story = {
  render: () => <Holdings data={data} open={() => {}} />,
};
export const Empty: Story = {
  render: () => (
    <Holdings
      data={valuation(
        {
          openingBalanceCents: "10000000",
          cashCents: "10000000",
          realizedPnlCents: "0",
          positions: [],
        },
        [],
      )}
      open={() => {}}
    />
  ),
};
export const Buy: Story = {
  render: () => (
    <OrderTicket
      account="preview"
      draft={{ symbol: "AAPL", side: "BUY" }}
      price={BigInt(18000)}
      held={10}
      cash={data.cash}
      live={true}
      close={() => {}}
      filled={() => {}}
      expire={() => {}}
      refresh={() => {}}
      submitOrder={async () => {
        throw new Error("Preview only");
      }}
    />
  ),
};
