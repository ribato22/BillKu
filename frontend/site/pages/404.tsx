import Head from "next/head";

export default function MissingPage() {
  return <main className="mx-auto max-w-xl px-5 py-20">
    <Head><title>Halaman tidak ditemukan · BillKu</title></Head>
    <h1 className="text-3xl font-semibold tracking-tight">Halaman tidak ditemukan</h1>
    <a href="/" className="mt-6 inline-block text-primary underline">Kembali ke beranda BillKu</a>
  </main>;
}
