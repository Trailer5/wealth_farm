import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./review.css";

export const metadata: Metadata = { title: "Manager 审阅收件箱 · Wealth Farm", description: "Wealth Farm Manager 报告审阅雏形" };

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}