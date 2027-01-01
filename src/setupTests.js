import '@testing-library/jest-dom/vitest';

// Each test is a new tab: the page keeps its chat in sessionStorage.
afterEach(() => sessionStorage.clear());
