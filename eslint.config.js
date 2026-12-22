/* eslint-disable import-x/no-default-export */
import eslintConfigPrettier from 'eslint-config-prettier';

import apifyEslintConfig from '@apify/eslint-config';

export default [...apifyEslintConfig, eslintConfigPrettier];
