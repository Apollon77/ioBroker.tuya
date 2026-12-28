import config from '@iobroker/ox-config/oxfmt.config.mjs';

export default {
    ...config,
    ignorePatterns: [...config.ignorePatterns, '.*/', 'admin/', 'build/', '/lib/', 'test/', 'tmp/'],
};
