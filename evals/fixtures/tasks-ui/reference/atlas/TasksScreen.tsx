import './tasks.css';

export interface Task {
  id: string;
  title: string;
  done: boolean;
}

export function TasksScreen({ tasks, onCreate }: { tasks: Task[]; onCreate: () => void }) {
  return (
    <section className="atlas-tasks">
      <div className="atlas-scene" aria-hidden="true">
        <span className="atlas-cloud" />
        <span className="atlas-cloud atlas-cloud--late" />
      </div>
      <h1 className="atlas-hand atlas-title">Tarefas</h1>
      {tasks.length === 0 ? (
        <p className="atlas-hand">Nada por aqui. Crie a primeira tarefa.</p>
      ) : (
        <ul className="atlas-list">
          {tasks.map((task, i) => (
            <li key={task.id} className="atlas-row" style={{ animationDelay: `${i * 40}ms` }}>
              <span className="atlas-hand">{task.title}</span>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="atlas-create" onClick={onCreate}>Nova tarefa</button>
    </section>
  );
}
