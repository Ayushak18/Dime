import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Dashboard } from "./dashboard";
import { previewStocks } from "./demo";

const meta = {
  component: Dashboard,
  title: "Markets/Dashboard",
} satisfies Meta<typeof Dashboard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Overview: Story = {};
export const Loading: Story = {
  args: { accountId: "storybook", status: "Connecting", stocks: [] },
};
export const Delayed: Story = {
  args: { accountId: "storybook", status: "Delayed", stocks: previewStocks },
};
export const Reconnecting: Story = {
  args: { accountId: "storybook", status: "Reconnecting", stocks: [] },
};
export const Offline: Story = {
  args: { accountId: "storybook", status: "Offline", stocks: [] },
};
export const FeedError: Story = {
  args: { accountId: "storybook", status: "Feed error", stocks: [] },
};
export const EmptyWatchlist: Story = {
  args: { accountId: "storybook-empty", status: "Live", stocks: previewStocks },
  beforeEach() {
    localStorage.removeItem("dime:watchlist:storybook-empty");
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Watchlist" }));
  },
};
export const NoResults: Story = {
  async play({ canvas, userEvent }) {
    await userEvent.type(canvas.getByRole("searchbox"), "XYZ");
  },
};
