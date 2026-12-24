import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { previewStocks } from "./demo";
import { PriceChart } from "./price-chart";

const meta = {
  title: "Markets/Price chart",
  component: PriceChart,
  args: { stock: previewStocks[0] },
  parameters: { layout: "padded" },
} satisfies Meta<typeof PriceChart>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Interactive: Story = { args: { demoIndex: 0 } };
export const Falling: Story = { args: { stock: previewStocks[1] } };
export const FirstQuote: Story = {
  args: {
    stock: { ...previewStocks[0], points: previewStocks[0].points.slice(0, 1) },
  },
};
