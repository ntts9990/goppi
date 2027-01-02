# Third-party notices

`tasks.json` holds 45 questions from two public collections. They keep the licenses of their
sources. The license of goppi does not replace those licenses. The value `canary` in `tasks.json` is
the text that both collections put in their files.

## BIG-Bench Hard

- Repository: <https://github.com/suzgunmirac/BIG-Bench-Hard>
- Revision: `9ee07bd481feebf959a6b59d61ea57bdcf30964d`
- License: MIT, with the text below
- Questions: 39, from eight source files

| Source file | Questions |
| --- | ---: |
| `bbh/tracking_shuffled_objects_three_objects.json` | 7 |
| `bbh/tracking_shuffled_objects_five_objects.json` | 2 |
| `bbh/logical_deduction_five_objects.json` | 6 |
| `bbh/logical_deduction_seven_objects.json` | 1 |
| `bbh/object_counting.json` | 7 |
| `bbh/navigate.json` | 5 |
| `bbh/web_of_lies.json` | 5 |
| `bbh/word_sorting.json` | 6 |

We changed the material. We added one line with the answer form to each question, for example "Reply
with the number only." The text of the source before that line is the same. We also wrote each
answer in that form: an option letter without parentheses, `yes` or `no` in lower case, or words
with a comma and a space between them.

The questions of this collection are a part of BIG-bench.

```text
MIT License

Copyright (c) 2022 suzgunmirac

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## BIG-bench

- Repository: <https://github.com/google/BIG-bench>
- Revision: `092b196c1f8f14a54bbc62f24759d43bde46dd3b`
- License: Apache-2.0. The [LICENSE](../../LICENSE) of this repository holds the same license text.
- Questions: six, from one source file

| Source file | Questions |
| --- | ---: |
| `bigbench/benchmark_tasks/arithmetic/3_digit_multiplication/task.json` | 6 |

We changed the material. We added one line with the answer form to each question: "Reply with the
number only, without commas." The text of the source before that line is the same, and each answer
is the same.

The source has no NOTICE file at this revision, and its LICENSE file names no copyright owner.
