import { ChangeDetectionStrategy, Component } from '@angular/core';
import { QuestionTableComponent } from '../components/question-table/question-table.component';
import { EditorDataService } from '../services/editor.data.service';

@Component({
  selector: 'app-chp',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    QuestionTableComponent
  ],
  templateUrl: './chp.component.html',
  styleUrl: './chp.component.scss'
})
export class EditorChpComponent {
  constructor(
    public editorDataService: EditorDataService
  ) {}

  protected get editorData() {
    this.editorDataService.hosted?.docVersion();
    return this.editorDataService.editorData;
  }
}