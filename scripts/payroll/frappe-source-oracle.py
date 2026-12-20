# Execute selected methods from the sibling checkout, not a reimplementation.
# Framework services outside the calculation seam are fixture adapters.
import ast
import datetime
import json
import math
import re
import sys
from datetime import date
from pathlib import Path
from types import SimpleNamespace as NS

root = Path(sys.argv[2]) if len(sys.argv) > 2 else Path('../frappe-review')
def throw(message):
    raise ValueError(message)

frappe = NS(db=NS(get_value=lambda *args, **kwargs: False), get_system_settings=lambda _: None,
            InvalidRoundingMethod=ValueError, _dict=NS, throw=throw)
scope = dict(cint=int, getdate=date.fromisoformat, frappe=frappe, NumericType=float, _=lambda text: text,
             re=re, math=math, datetime=datetime, date_diff=lambda end, start: (end - start).days,
             is_statutory_enabled=lambda *args: True)

def load(path, functions, constants=(), cls=None):
    nodes = ast.parse(path.read_text(encoding='utf-8')).body
    if cls:
        nodes = next(node.body for node in nodes if isinstance(node, ast.ClassDef) and node.name == cls)
    defs = {node.name: node for node in nodes if isinstance(node, ast.FunctionDef)}
    assigns = {target.id: node for node in nodes if isinstance(node, ast.Assign)
               for target in node.targets if isinstance(target, ast.Name)}
    selected = [assigns[name] for name in constants] + [defs[name] for name in functions]
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(path), 'exec'), scope)

load(root / 'frappe/frappe/utils/data.py', ('flt', 'rounded', '_bankers_rounding_legacy'))
load(Path(sys.argv[1]), ('add_timesheet_earning_component', 'get_amount_based_on_payment_days',
     'set_net_pay', 'on_submit'), cls='SalarySlip')
india = root / 'india-payroll/india_payroll/india_payroll'
load(india / 'epf.py', ('get_employer_contributions', 'get_epf_wage_ceilings', '_ceiling_shares', '_revised_share',
     'cap_pf_wage', 'get_eps_ceilings', 'get_eps_wage', '_epfo_round', '_is_pf_wage_row', 'is_pf_wage_component'),
     ('EPF_EMPLOYER_COMPONENT', 'EPS_COMPONENT', 'EDLI_COMPONENT', 'EPF_ADMIN_COMPONENT', 'EPF_EMPLOYER_COMPONENTS',
      'EPF_WAGE_CEILING', 'EPF_WAGE_CEILING_REVISED_ON', 'EPF_PREVIOUS_WAGE_CEILING', 'EPF_EMPLOYEE_RATE',
      'EPF_EMPLOYER_RATE', 'EPS_RATE', 'EDLI_RATE', 'EPF_ADMIN_RATE', 'PF_WAGE_COMPONENT_PATTERNS', '_PF_WAGE_COMPONENT_RE'))
load(india / 'esi.py', ('get_esi_split', 'esi_wage', '_is_payable', '_is_esi_wage_row', 'is_esi_wage_component'),
     ('ESI_WAGE_CEILING', 'ESI_WAGE_CEILING_DISABILITY', 'EMPLOYEE_ESI_RATE', 'EMPLOYER_ESI_RATE',
      'ESI_WAGE_COMPONENT_PATTERNS', '_ESI_WAGE_COMPONENT_RE'))
load(india / 'professional_tax.py', ('_get_state_config', '_compute_pt_monthly', '_slab_amount'), ('STATE_PT_CONFIG',))
load(india / 'lwf.py', ('_is_deduction_month',), ('LWF_STATE_CONFIG', '_HALF_YEARLY_MONTHS', '_ANNUAL_MONTHS'))

class Row(dict):
    __getattr__ = dict.__getitem__

def statutory(test):
    earnings = [Row(salary_component=key, amount=values[0], default_amount=values[1])
                for key, values in test['components'].items()]
    start, end = test['start'], test['end']
    config = dict(epf_applicable=True, eps_member=True, start_date=start, end_date=end)
    pf_wage = sum(row.amount for row in earnings if scope['_is_pf_wage_row'](row))
    ceilings = scope['get_epf_wage_ceilings'](start, end)
    pf = scope['_epfo_round'](scope['cap_pf_wage'](pf_wage, ceilings) * scope['EPF_EMPLOYEE_RATE'])
    employer = scope['get_employer_contributions'](earnings, config)
    esi_paid = scope['esi_wage'](earnings)
    esi_full = scope['esi_wage'](earnings, 'default_amount')
    esi = scope['get_esi_split'](esi_paid, ceiling_gross=esi_full, is_person_with_disability=test.get('disabled', False))
    end = date.fromisoformat(end)
    state = test.get('state', 'Maharashtra')
    pt = scope['_compute_pt_monthly'](test['gross'], scope['_get_state_config'](state, end), end.month, test.get('gender', 'Male'))
    lwf = scope['LWF_STATE_CONFIG'][state]
    deduct_lwf = scope['_is_deduction_month'](lwf['frequency'], end.month)
    return dict(pf=pf, employerPf=employer['Employer Provident Fund'] + employer['Employer Pension Scheme'],
                esi=esi.employee, employerEsi=esi.employer, pt=pt,
                lwf=lwf['employee'] if deduct_lwf else 0, employerLwf=lwf['employer'] if deduct_lwf else 0)

inputs = json.load(sys.stdin)
for test in inputs:
    if 'components' in test:
        print(json.dumps(statutory(test)))
        continue
    doc = NS(
        timesheets=[NS(working_hours=hours) for hours in test.get('selectedHours', [])],
        exchange_rate=1,
        salary_structure='synthetic',
        start_date='2026-02-01', end_date='2026-02-28',
        joining_date=date.fromisoformat(test.get('joining', '2026-02-01')),
        relieving_date=(date.fromisoformat(test['relieving']) if test.get('relieving') else None),
        total_working_days=test['workingDays'], payment_days=test['payableDays'],
        precision=lambda _: 2,
        set_net_total_in_words=lambda: None,
        hour_rate=0,
    )
    doc.get = lambda key: getattr(doc, key, None)
    doc.get_component_totals = lambda _: test.get('deductions', 0)
    doc.add_earning_for_hourly_wages = lambda doc, component, amount: setattr(doc, 'wages', amount)
    core = test.get('salary', 0)
    use_days = test.get('prorate', True)
    if 'rate' in test:
        doc._timesheet_component = 'Hourly Wages'
        scope['add_timesheet_earning_component'](doc, NS(hour_rate=test['rate'], timesheet_component=doc._timesheet_component))
        core = doc.wages
        use_days = test.get('prorate', False)
    row = NS(amount=core, additional_amount=0, additional_salary=False, default_amount=core,
             depends_on_payment_days=use_days, salary_component=getattr(doc, '_timesheet_component', 'Basic'),
             precision=lambda _: 2)
    doc.gross_pay, _ = scope['get_amount_based_on_payment_days'](doc, row)
    scope['set_net_pay'](doc)
    rejection = None
    if test.get('deductions', 0) > test.get('salary', 0):
        try:
            scope['on_submit'](doc)
        except ValueError as error:
            rejection = str(error)
    print(json.dumps(dict(gross=doc.gross_pay, net=doc.net_pay, rejection=rejection)))
