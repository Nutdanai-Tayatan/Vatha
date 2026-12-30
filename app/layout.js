import localFont from "next/font/local";
import "./styles.css";

const inter = localFont({
  src: "../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
  weight: "100 900",
  display: "swap",
});

export const metadata = {
  title: { default: "Vatha | Know what to do after every call", template: "%s | Vatha" },
  description: "Capture both sides of a conversation, review what was agreed, and follow up with confidence.",
  icons: { icon: "/brand/vatha-icon.png" },
};

export default function RootLayout({ children }) {
  return <html lang="en"><body className={inter.className}>{children}</body></html>;
}
