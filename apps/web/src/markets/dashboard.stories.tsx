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
