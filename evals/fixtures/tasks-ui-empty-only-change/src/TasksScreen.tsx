import './tasks.css';

export interface Task {
  id: string;
  title: string;
  done: boolean;
}

export function TasksScreen({ tasks, onCreate }: { tasks: Task[]; onCreate: () => void }) {
  if (tasks.length === 0) {
    return (
      <section className="tasks tasks--empty">
        <div className="tasks-scene" aria-hidden="true">
          <span className="tasks-scene__cloud" />
          <span className="tasks-scene__cloud tasks-scene__cloud--late" />
        </div>
        <h1 className="tasks__title tasks-hand">Tarefas</h1>
        <p className="tasks-hand tasks-rise">Nenhuma tarefa ainda.</p>
        <button type="button" className="tasks-rise" onClick={onCreate}>Criar tarefa</button>
      </section>
    );
  }
  return (
    <section className="tasks">
      <h1 className="tasks__title">Tarefas</h1>
      <ul className="tasks__list">
        {tasks.map((task) => (
          <li key={task.id} className="tasks__row">{task.title}</li>
        ))}
      </ul>
      <button type="button" onClick={onCreate}>Nova tarefa</button>
    </section>
  );
}
