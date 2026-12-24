import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";
import { StockCard } from "./stock-card";
import { previewStocks } from "./demo";

const meta = {
  title: "Markets/Stock card",
  component: StockCard,
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 440, margin: 24 }}>
        <Story />
      </div>
    ),
  ],
  args: {
    stock: previewStocks[0],
    selected: false,
    saved: false,
    onSelect: fn(),
    onSave: fn(),
  },
} satisfies Meta<typeof StockCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Rising: Story = {};
export const Falling: Story = { args: { stock: previewStocks[1] } };
export const Selected: Story = { args: { selected: true, saved: true } };
export const Unchanged: Story = {
  args: {
    stock: {
      symbol: "AAPL",
      name: "Apple Inc.",
      points: [
        { time: 0, price: 100 },
        { time: 3000, price: 100 },
      ],
    },
  },
};
