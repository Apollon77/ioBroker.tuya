import config from '@iobroker/ox-config';

export default {
    ...config,
    ignorePatterns: ['.*/', 'admin/', 'build/', '/lib/', 'test/', 'tmp/'],
    rules: {
        'jsdoc/require-param': 'off',
        'typescript/no-require-imports': 'off',
    },
};
