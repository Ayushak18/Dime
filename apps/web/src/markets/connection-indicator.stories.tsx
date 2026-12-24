import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { ConnectionIndicator } from "./dashboard";

const meta = {
  title: "Markets/Connection indicator",
  component: ConnectionIndicator,
  parameters: { layout: "centered" },
} satisfies Meta<typeof ConnectionIndicator>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Live: Story = { args: { status: "Live" } };
export const Connecting: Story = { args: { status: "Connecting" } };
export const Delayed: Story = { args: { status: "Delayed" } };
export const Reconnecting: Story = { args: { status: "Reconnecting" } };
export const Offline: Story = { args: { status: "Offline" } };
export const FeedError: Story = { args: { status: "Feed error" } };
