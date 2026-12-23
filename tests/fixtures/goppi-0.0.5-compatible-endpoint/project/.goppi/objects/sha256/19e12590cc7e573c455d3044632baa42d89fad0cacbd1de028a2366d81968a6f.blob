export async function runTask(instruction) {
  const task = JSON.parse(instruction)
  if (task.schema !== "goppi.synthetic_arithmetic_task.v1" || task.operator !== "add" || !Number.isFinite(task.left) || !Number.isFinite(task.right)) {
    throw new TypeError("invalid synthetic arithmetic instruction")
  }
// GOPPI:EVOLVE:arithmetic-operation:START
  const answer = task.left - task.right
// GOPPI:EVOLVE:arithmetic-operation:END
  return JSON.stringify({ schema: "goppi.synthetic_arithmetic_answer.v1", case_id: task.case_id, answer })
}
