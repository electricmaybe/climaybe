// Import first in every test that calls git. A git hook exports these variables for the
// repository it runs in; the tests must only ever work on their own temporary repositories.
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[name];
