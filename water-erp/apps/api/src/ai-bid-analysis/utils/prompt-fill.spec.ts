import { fillPrompt } from './prompt-fill';

it('填进去的内容原样保留（$&、$`、$\' 都不当替换符），填完不再扫描，未知占位符不动', () => {
  const out = fillPrompt('A={{X}} B={{Y}} C={{X}} ?={{UNKNOWN}}', { X: "总价 $& 与 $` 和 $' {{Y}}", Y: 'b' });
  expect(out).toBe("A=总价 $& 与 $` 和 $' {{Y}} B=b C=总价 $& 与 $` 和 $' {{Y}} ?={{UNKNOWN}}");
});
