/** Unreachable browser stub for Node-only branches retained by third-party packages. */
const unavailable = () => {
    throw new Error('Node filesystem APIs are unavailable in the browser.');
};

export const promises = { access: unavailable };
export const createReadStream = unavailable;
export default { promises, createReadStream };
