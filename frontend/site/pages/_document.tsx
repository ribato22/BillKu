import { Head, Html, Main, NextScript, type DocumentProps } from "next/document";

export default function Document({ __NEXT_DATA__ }: DocumentProps) {
  return (
    <Html lang={__NEXT_DATA__.page === "/en" ? "en" : "id"}>
      <Head /><body><Main /><NextScript /></body>
    </Html>
  );
}
