/**
 * Component: Not Found Page
 * Documentation: documentation/frontend/components.md
 */

import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900 px-4">
      <div className="max-w-md w-full text-center space-y-4">
        <h1 className="text-2xl font-semibold text-gray-900 dark:text-gray-100">Page not found</h1>
        <p className="text-gray-600 dark:text-gray-400">This page does not exist.</p>
        <Link
          href="/"
          className="inline-block px-4 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-700"
        >
          Home
        </Link>
      </div>
    </main>
  );
}
