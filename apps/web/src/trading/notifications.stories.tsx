import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { NotificationBell } from "./notifications";

const items = (
  ["FILLED", "PARTIAL", "TRIGGERED", "CANCELLED", "FAILED"] as const
).map((kind, i) => ({
  id: String(i),
  kind,
  occurredAt: "2026-12-25T09:00:00Z",
  readAt: i < 2 ? null : "2026-12-25T09:10:00Z",
  message: [
    "Bought 2 AAPL at $150.00 avg",
    "Sold 10 MSFT at $320.00 avg · 5 remaining",
    "AAPL · Stop reached. Your limit order is open.",
    "MSFT · Cancelled 5 unfilled shares",
    "AAPL · Insufficient funds",
  ][i],
}));
const meta = {
  title: "Trading/Notifications",
  component: NotificationBell,
  decorators: [
    (Story) => (
      <div style={{ display: "flex", justifyContent: "flex-end", padding: 24 }}>
        <Story />
      </div>
    ),
  ],
  args: {
    data: { unread: 2, items },
    error: false,
    toast: undefined,
    dismiss: () => {},
    mark: async () => {},
    sync: async () => {},
  },
} satisfies Meta<typeof NotificationBell>;
export default meta;
type Story = StoryObj<typeof meta>;
export const History: Story = {
  async play({ canvas, userEvent }) {
    await userEvent.click(
      canvas.getByRole("button", { name: /Notifications/ }),
    );
  },
};
export const Empty: Story = {
  args: { data: { unread: 0, items: [] } },
  play: History.play,
};
export const Unavailable: Story = {
  args: { data: undefined, error: true },
  play: History.play,
};
export const LiveFill: Story = { args: { toast: items[0] } };
