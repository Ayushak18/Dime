import type { StorybookConfig } from "@storybook/nextjs-vite";

const config: StorybookConfig = {
  framework: "@storybook/nextjs-vite",
  staticDirs: [
    "../public",
    { from: "../node_modules/@fontsource-variable/inter/files", to: "/assets/files" },
  ],
  stories: ["../src/**/*.stories.tsx"],
};
export default config;
