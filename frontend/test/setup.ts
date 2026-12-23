import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Each test gets a clean document. Without this a component left mounted by
// one test is still found by the next one's query, and the failure shows up
// somewhere unrelated to the cause.
afterEach(cleanup);
