import { BrowserRouter as Router, Routes, Route, useNavigate } from 'react-router-dom';
import { useState, useEffect, useRef, useMemo } from 'react';
import axiosInstance from 'axios';
import './index.css';
import { downloadScheduleAsPNG } from './pdfUtils';
import { getDifficulty } from './difficulty_map';

// Standard axios import
const axiosObj = axiosInstance;

// Helper to parse time string (e.g. "08:00 AM" -> 480 minutes)
function parseTimeStr(timeStr, ampm) {
  if (!timeStr) return 0;
  let [h, m] = timeStr.split(':').map(Number);
  const period = ampm ? ampm.toUpperCase() : '';
  if (period === 'NN') {
    return 12 * 60 + m;
  }
  if (period === 'PM' && h < 12) h += 12;
  if (period === 'AM' && h === 12) h = 0;
  return h * 60 + m;
}

// Pre-process schedule string to normalize day ranges and full day names
function normalizeScheduleStr(raw) {
  if (!raw) return '';
  let s = raw;
  s = s.replace(/\bTHU(?:RS(?:DAY)?)?\b/gi, 'H');
  s = s.replace(/\bTUE(?:S(?:DAY)?)?\b/gi, 'T');
  s = s.replace(/\bMON(?:DAY)?\b/gi, 'M');
  s = s.replace(/\bWED(?:NES(?:DAY)?)?\b/gi, 'W');
  s = s.replace(/\bFRI(?:DAY)?\b/gi, 'F');
  s = s.replace(/\bSUN(?:DAY)?\b/gi, 'SU');
  s = s.replace(/\bSAT(?:UR(?:DAY)?)?\b/gi, 'S');
  s = s.replace(/M-TH/g, 'MTWH');
  s = s.replace(/M-SU/g, 'MTWHFS');
  s = s.replace(/M-F/g, 'MTWHF');
  s = s.replace(/M-S(?!U)/g, 'MTWHFS');
  return s;
}

function formatTime(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const period = h >= 12 ? 'PM' : 'AM';
  const displayH = h % 12 === 0 ? 12 : h % 12;
  return `${displayH}:${m.toString().padStart(2, '0')} ${period}`;
}

// =============================================
// WEEKLY CALENDAR COMPONENT (Dark Mode)
// =============================================
function WeeklyCalendar({ schedule, id }) {
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const times = [];
  for (let h = 7; h <= 21; h++) {
    times.push(`${h === 12 ? 12 : h % 12}:00 ${h >= 12 ? 'PM' : 'AM'}`);
    times.push(`${h === 12 ? 12 : h % 12}:30 ${h >= 12 ? 'PM' : 'AM'}`);
  }

  const sessions = useMemo(() => {
    const all = [];
    const seenSessions = new Set();

    schedule.forEach(unit => {
      unit.forEach(row => {
        const raw = row.schedule_raw;
        if (!raw || raw === 'TBA') return;
        const normalized = normalizeScheduleStr(raw);
        const parts = normalized.split('/').map(p => p.trim());
        parts.forEach(part => {
          const match = part.match(/([MTWHFS]+)\s+(\d{1,2}:\d{2})\s*(AM|PM|NN)?\s*-\s*(\d{1,2}:\d{2})\s*(AM|PM|NN)/i);
          if (match) {
            const daysRaw = match[1];
            const endAMPM = match[5].toUpperCase();
            const startAMPMRaw = (match[3] || '').toUpperCase();
            
            const endM = parseTimeStr(match[4], endAMPM);
            let startM = parseTimeStr(match[2], startAMPMRaw || endAMPM);

            if (!startAMPMRaw && startM > endM) {
              const altStartM = parseTimeStr(match[2], endAMPM === 'PM' ? 'AM' : 'PM');
              if (altStartM < endM) startM = altStartM;
            }
            
            const activeDays = [];
            if (daysRaw.includes('M')) activeDays.push('Mon');
            if (daysRaw.includes('T')) activeDays.push('Tue');
            if (daysRaw.includes('W')) activeDays.push('Wed');
            if (daysRaw.includes('H')) activeDays.push('Thu');
            if (daysRaw.includes('F')) activeDays.push('Fri');
            if (daysRaw.includes('S')) activeDays.push('Sat');

            activeDays.forEach(d => {
              const sessionKey = `${row.course_code}-${d}-${startM}-${endM}`;
              if (!seenSessions.has(sessionKey)) {
                all.push({
                  day: d,
                  start: startM,
                  end: endM,
                  code: row.course_code,
                  section: row.section,
                  title: row.title,
                  instructor: row.instructor
                });
                seenSessions.add(sessionKey);
              }
            });
          }
        });
      });
    });
    return all;
  }, [schedule]);

  const hasOverlap = (s1, idx) => {
    return sessions.some((s2, idx2) => 
      idx !== idx2 && 
      s1.day === s2.day && 
      s1.start < s2.end && s1.end > s2.start
    );
  };

  return (
    <div id={id} className="calendar-grid-container" style={{ margin: '0 auto', maxWidth: '1200px' }}>
      <div className="calendar-header">
        <div className="time-col-header"></div>
        {days.map(d => <div key={d} className="day-col-header">{d}</div>)}
      </div>
      <div className="calendar-body">
        <div className="time-column">
          {times.map(t => <div key={t} className="time-slot-label">{t}</div>)}
        </div>
        <div className="grid-content">
          {times.map((_, i) => (
            <div key={i} className="grid-row-line" style={{ top: `${i * 30}px` }}></div>
          ))}
          {days.map((_, i) => (
            <div key={i} className="grid-col-line" style={{ left: `${(i / 6) * 100}%` }}></div>
          ))}
          
          {sessions.map((s, idx) => {
            const startPos = (s.start - 7 * 60) / 30 * 30; // 30px per 30 mins
            const duration = (s.end - s.start) / 30 * 30;
            const dayIdx = days.indexOf(s.day);
            const isConflicting = hasOverlap(s, idx);
            
            const hash = s.code.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 0);
            const hue = ((hash % 360) + 360) % 360;
            
            return (
              <div 
                key={idx} 
                className="calendar-session-block"
                style={{
                  top: `${startPos}px`,
                  height: `${Math.max(duration, 20)}px`,
                  left: `${(dayIdx / 6) * 100}%`,
                  width: `${(1 / 6) * 100}%`,
                  background: isConflicting ? 'rgba(239, 68, 68, 0.2)' : `hsla(${hue}, 70%, 50%, 0.15)`,
                  borderLeft: `4px solid ${isConflicting ? '#ef4444' : `hsla(${hue}, 70%, 50%, 0.8)`}`,
                  borderTop: isConflicting ? '2px solid #ef4444' : 'none',
                  borderRight: isConflicting ? '2px solid #ef4444' : 'none',
                  borderBottom: isConflicting ? '2px solid #ef4444' : 'none',
                  zIndex: isConflicting ? 100 : 10
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <div className="session-code" style={{ color: '#ffffff', fontWeight: 'bold' }}>
                    {s.code} {isConflicting && '⚠️'}
                  </div>
                  <div className="session-section">{s.section}</div>
                </div>
                <div className="session-title">{s.title}</div>
                <div className="session-time" style={{ fontSize: '0.7rem', opacity: 0.8, marginTop: '2px', fontWeight: '500' }}>
                  {formatTime(s.start)} - {formatTime(s.end)}
                </div>
                <div className="session-instructor">{s.instructor}</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// =============================================
// AI ADVISOR COMPONENT (Dark Mode)
// =============================================
function ScheduleAIAdvisor({ schedule, preferences, matchScore }) {
  const [analysis, setAnalysis] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleAnalyze = async () => {
    setLoading(true);
    setError('');
    setAnalysis('');
    try {
      const res = await axiosObj.post('http://localhost:3000/api/ai/analyze-schedule', {
        schedule: schedule.schedule,
        preferences,
        matchScore
      });
      setAnalysis(res.data.analysis);
    } catch (err) {
      const msg = err.response?.data?.error
        || (err.code === 'ERR_NETWORK' ? 'Cannot reach server — is the backend running on port 3000?' : err.message)
        || 'AI analysis unavailable';
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (schedule && preferences) {
      handleAnalyze();
    }
  }, [schedule?.schedule, preferences]);

  return (
    <div className="ai-advisor-panel" style={{
      width: '100%',
      background: '#1e293b',
      borderRadius: '16px',
      border: '1px solid #334155',
      padding: '1.5rem',
      display: 'flex',
      flexDirection: 'column',
      gap: '1rem',
      boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.3)',
      maxHeight: '800px',
      overflowY: 'auto'
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.5rem' }}>
        <div style={{ 
          width: '40px', height: '40px', background: '#3b82f6', borderRadius: '12px', 
          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.5rem' 
        }}>
          🤖
        </div>
        <div>
          <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, color: '#f8fafc' }}>VLAD Advisor</h3>
        </div>
      </div>

      {loading ? (
        <div style={{ padding: '2rem 0', textAlign: 'center' }}>
          <div className="spinner" style={{ width: '30px', height: '30px', margin: '0 auto 1rem' }}></div>
          <p style={{ fontSize: '0.85rem', color: '#94a3b8' }}>Analyzing permutations...</p>
        </div>
      ) : error ? (
        <div style={{ padding: '1rem', background: 'rgba(239, 68, 68, 0.1)', borderRadius: '12px', border: '1px solid rgba(239, 68, 68, 0.3)' }}>
          <p style={{ fontSize: '0.8rem', color: '#f87171', margin: 0 }}>{error}</p>
          <button onClick={handleAnalyze} style={{ marginTop: '0.75rem', background: '#ef4444', border: 'none', color: 'white', padding: '4px 10px', borderRadius: '6px', fontSize: '0.7rem', cursor: 'pointer' }}>Retry</button>
        </div>
      ) : (
        <div className="analysis-content" style={{ fontSize: '0.9rem', color: '#cbd5e1', lineHeight: '1.6' }}>
          {analysis ? (
             <div style={{ whiteSpace: 'pre-wrap' }}>{analysis}</div>
          ) : (
            <p style={{ color: '#64748b', fontStyle: 'italic' }}>Select a schedule to see AI analysis.</p>
          )}
        </div>
      )}
      
      <div style={{ marginTop: 'auto', paddingTop: '1rem', borderTop: '1px solid #334155', fontSize: '0.65rem', color: '#64748b', textAlign: 'center' }}>
        Powered by Groq Llama 3.3 · VLAD Advisor
      </div>
    </div>
  );
}

// =============================================
// QUESTIONNAIRE MODAL COMPONENT (Dark Mode)
// =============================================
function SchedulerQuestionnaire({ advisedSubjects, offerings, onGenerate, onCancel }) {
  const [qStep, setQStep] = useState(1);
  const [answers, setAnswers] = useState({
    timeTolerance: {},
    pedagogy: {},
    intensity: {},
    flow: {},
    fixed: { freeDays: [], cutOff: '08:30 PM' },
    ranking: ['Time Tolerance', 'Professor Priority', 'Professional Intensity', 'Gap/Minor Strategy'],
    preferredProfessors: [],
    permissions: { threeMajors: false, fourConsecutive: false }
  });

  const RANKING_DESCRIPTIONS = {
    'Time Tolerance': 'How strictly you want the system to avoid 7:30 AM or late night slots.',
    'Professor Priority': 'The weight given to your preferred instructors vs. slot convenience.',
    'Professional Intensity': 'Strategies for major subject placement and daily cognitive load.',
    'Gap/Minor Strategy': 'How to handle gaps, lunch breaks, and placement of GE/Minor subjects.'
  };

  const isElectivePlaceholder = (code) => {
    const electivePrefixes = ['CSEC', 'ITEC', 'ISEC', 'CSGE', 'ITGE', 'ISGE', 'CSME', 'MSGE'];
    return electivePrefixes.some(prefix => code.startsWith(prefix)) && 
           (/00\d$/.test(code) || code.length <= 7);
  };

  const availableInstructors = useMemo(() => {
    if (!offerings.length || !advisedSubjects.length) return [];
    const instructorItems = [];
    const seen = new Set();
    offerings.forEach(off => {
      const isMatch = advisedSubjects.some(advisedCode => {
        const advCodeClean = typeof advisedCode === 'string' ? advisedCode : advisedCode.course_code;
        if (off.course_code === advCodeClean) return true;
        if (isElectivePlaceholder(advCodeClean)) {
          const prefix = advCodeClean.match(/^[A-Z]+/)[0];
          return off.course_code.startsWith(prefix);
        }
        return false;
      });
      if (isMatch && off.instructor && off.instructor !== 'TO BE ASSIGNED') {
        const names = off.instructor.split(/[/,]/).map(n => n.trim());
        names.forEach(name => {
          if (name) {
            const key = `${name}-${off.course_code}`;
            if (!seen.has(key)) {
              seen.add(key);
              instructorItems.push({ id: key, name: name, code: off.course_code, title: off.title });
            }
          }
        });
      }
    });
    return instructorItems.sort((a, b) => a.name.localeCompare(b.name));
  }, [offerings, advisedSubjects]);

  const renderQuestion = (category, key, question) => (
    <div style={{ marginBottom: '2rem', textAlign: 'left' }}>
      <p style={{ fontSize: '1.1rem', marginBottom: '1rem', color: '#f8fafc' }}>{question}</p>
      <div style={{ display: 'flex', gap: '1rem', justifyContent: 'space-between', alignItems: 'center' }}>
        {[1, 2, 3, 4, 5].map(val => (
          <button
            key={val}
            onClick={() => setAnswers(prev => ({
              ...prev,
              [category]: { ...prev[category], [key]: val }
            }))}
            style={{
              flex: 1,
              padding: '0.75rem',
              borderRadius: '12px',
              border: answers[category][key] === val ? '1px solid #3b82f6' : '1px solid #334155',
              background: answers[category][key] === val ? 'linear-gradient(135deg, #3b82f6, #2563eb)' : '#0f172a',
              color: 'white',
              transition: 'all 0.2s',
              fontWeight: 'bold',
              cursor: 'pointer'
            }}
          >
            {val}
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.5rem', color: '#64748b', fontSize: '0.8rem' }}>
        <span>Strongly Disagree</span>
        <span>Strongly Agree</span>
      </div>
    </div>
  );

  const isStepValid = () => {
    switch(qStep) {
      case 1:
        return answers.timeTolerance['730aversion'] && answers.timeTolerance['eveningFlex'] && answers.timeTolerance['anchor9to4'];
      case 2:
        if (availableInstructors.length === 0) return true;
        return !!answers.pedagogy['timeFirst'];
      case 3:
        return answers.intensity['peakMorning'] && answers.intensity['intensiveGaps'] && answers.intensity['subjectPriority'];
      case 4:
        return answers.flow['gapStrategy'] && answers.flow['minorMorning'] && answers.flow['marathonMode'];
      default:
        return true;
    }
  };

  return (
    <div className="questionnaire-backdrop">
      <div className="questionnaire-modal">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2rem' }}>
          <div>
            <span style={{ color: '#3b82f6', fontSize: '0.9rem', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '1px' }}>Step {qStep} of 7</span>
            <h2 style={{ margin: 0, fontSize: '1.5rem', color: '#e2e8f0' }}>Personalized Architect</h2>
          </div>
          <button onClick={onCancel} style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '1.5rem', cursor: 'pointer' }}>×</button>
        </div>

        {qStep === 1 && (
          <div>
            <h3 style={{ marginBottom: '1.5rem', color: '#3b82f6' }}>Part 1: Extreme Slot Tolerance (Time)</h3>
            {renderQuestion('timeTolerance', '730aversion', '"I am willing to take 7:30 AM classes if it results in a better overall schedule."')}
            {renderQuestion('timeTolerance', 'eveningFlex', '"I am comfortable with evening classes (5:00 PM – 8:30 PM) to avoid morning traffic."')}
            {renderQuestion('timeTolerance', 'anchor9to4', '"I prioritize a standard mid-day window, even if classes are spread across more days."')}
          </div>
        )}

        {qStep === 2 && (
          <div>
            <h3 style={{ marginBottom: '1.5rem', color: '#3b82f6' }}>Part 2: Pedagogy vs. Convenience (Professors)</h3>
            <div style={{ marginBottom: '3rem', padding: '1.5rem', background: '#0f172a', borderRadius: '16px', border: '1px solid #334155' }}>
              <h4 style={{ margin: '0 0 1rem', color: '#3b82f6' }}>Professor Prioritization</h4>
              {availableInstructors.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', maxHeight: '200px', overflowY: 'auto' }}>
                  {availableInstructors.map((item) => {
                    const isSelected = answers.preferredProfessors.some(p => p.id === item.id);
                    return (
                      <div key={item.id} onClick={() => {
                        const next = isSelected ? answers.preferredProfessors.filter(p => p.id !== item.id) : [...answers.preferredProfessors, item];
                        setAnswers(prev => ({ ...prev, preferredProfessors: next }));
                      }} style={{
                        padding: '1rem', background: isSelected ? 'rgba(59, 130, 246, 0.1)' : '#1e293b',
                        border: `1px solid ${isSelected ? '#3b82f6' : '#334155'}`, borderRadius: '12px',
                        display: 'flex', alignItems: 'center', gap: '1.25rem', cursor: 'pointer'
                      }}>
                        <div style={{ width: '24px', height: '24px', borderRadius: '6px', border: `2px solid ${isSelected ? '#3b82f6' : '#475569'}`, background: isSelected ? '#3b82f6' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white' }}>{isSelected && '✓'}</div>
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: '1rem', fontWeight: 'bold', color: isSelected ? '#3b82f6' : '#e2e8f0', marginBottom: '0.25rem' }}>{item.name}</div>
                          <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}><span style={{ color: '#3b82f6' }}>{item.code}</span> • {item.title}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : <p style={{ textAlign: 'center', color: '#64748b', fontStyle: 'italic' }}>No specific instructors found.</p>}
            </div>
            {answers.preferredProfessors.length > 0 && renderQuestion('pedagogy', 'loyalty', '"I would choose a specific professor even if their class is at an inconvenient time."')}
            {renderQuestion('pedagogy', 'timeFirst', '"I don\'t care who the professor is as long as the time slot is perfect."')}
            {answers.preferredProfessors.length > 0 && renderQuestion('pedagogy', 'matching', '"How important is it that your schedule matches the specific professors you selected earlier?"')}
          </div>
        )}

        {qStep === 3 && (
          <div>
            <h3 style={{ marginBottom: '1.5rem', color: '#3b82f6' }}>Part 3: Professional Intensity (Majors)</h3>
            {renderQuestion('intensity', 'peakMorning', '"I prefer to have my Professional subjects in the morning when I am most alert."')}
            {renderQuestion('intensity', 'intensiveGaps', '"I want back-to-back major subjects even if it means no lunch break."')}
            {renderQuestion('intensity', 'subjectPriority', '"How critical is it that your major subjects are prioritized over minors/GEs?"')}
          </div>
        )}

        {qStep === 4 && (
          <div>
            <h3 style={{ marginBottom: '1.5rem', color: '#3b82f6' }}>Part 4: "Flow" Strategy (Gaps & Minors)</h3>
            {renderQuestion('flow', 'gapStrategy', '"I prefer long breaks (2-3 hours) between classes to study or rest."')}
            {renderQuestion('flow', 'minorMorning', '"I don\'t mind having GEs/Minors early in the morning."')}
            {renderQuestion('flow', 'marathonMode', '"I prefer a compact schedule (all classes in a row) to finish early."')}
          </div>
        )}

        {qStep === 5 && (
          <div>
            <h3 style={{ marginBottom: '1.5rem', color: '#3b82f6' }}>Part 5: Fixed Preferences (Hard Constraints)</h3>
            <div style={{ marginBottom: '2.5rem' }}>
              <p style={{ color: '#e2e8f0', marginBottom: '1rem', fontWeight: 'bold' }}>Preferred Free Days:</p>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => (
                  <button key={day} onClick={() => {
                    const next = answers.fixed.freeDays.includes(day) ? answers.fixed.freeDays.filter(d => d !== day) : [...answers.fixed.freeDays, day];
                    setAnswers(prev => ({ ...prev, fixed: { ...prev.fixed, freeDays: next } }));
                  }} style={{
                    padding: '0.75rem 1.25rem', borderRadius: '10px', background: answers.fixed.freeDays.includes(day) ? '#3b82f6' : '#0f172a',
                    color: 'white', border: `1px solid ${answers.fixed.freeDays.includes(day) ? '#3b82f6' : '#334155'}`, cursor: 'pointer'
                  }}>{day}</button>
                ))}
              </div>
            </div>
            <div style={{ marginBottom: '1.5rem' }}>
              <p style={{ color: '#e2e8f0', marginBottom: '0.4rem', fontWeight: 'bold' }}>Hard Cut-off Time:</p>
              <p style={{ color: '#94a3b8', fontSize: '0.75rem', marginBottom: '0.75rem' }}>
                The system will flag any classes ending after this time as violations — choose when you want to stop having classes.
              </p>
              <select value={answers.fixed.cutOff} onChange={(e) => setAnswers(prev => ({ ...prev, fixed: { ...prev.fixed, cutOff: e.target.value } }))}
                style={{ width: '100%', padding: '1rem', borderRadius: '12px', background: '#0f172a', color: 'white', border: '1px solid #334155' }}>
                <option>04:00 PM</option><option>05:00 PM</option><option>06:00 PM</option><option>07:00 PM</option><option>08:30 PM</option>
              </select>
            </div>
          </div>
        )}

        {qStep === 6 && (
          <div>
            <h3 style={{ marginBottom: '1.5rem', color: '#3b82f6' }}>Final Step: Global Priority Ranking</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }} onDragOver={(e) => e.preventDefault()}>
              {answers.ranking.map((item, idx) => (
                <div key={item} draggable onDragStart={(e) => { e.dataTransfer.setData('text/plain', idx); e.currentTarget.style.opacity = '0.4'; }}
                  onDragEnd={(e) => e.currentTarget.style.opacity = '1'}
                  onDrop={(e) => {
                    e.preventDefault();
                    const draggedIdx = parseInt(e.dataTransfer.getData('text/plain'));
                    const newRank = [...answers.ranking];
                    const [removed] = newRank.splice(draggedIdx, 1);
                    newRank.splice(idx, 0, removed);
                    setAnswers(prev => ({ ...prev, ranking: newRank }));
                  }} style={{ 
                    padding: '1.25rem', background: idx === 0 ? 'rgba(59, 130, 246, 0.1)' : '#0f172a', 
                    border: `1px solid ${idx === 0 ? '#3b82f6' : '#334155'}`, borderRadius: '16px', 
                    display: 'flex', alignItems: 'center', gap: '1.5rem', cursor: 'grab'
                  }}>
                  <span style={{ width: '32px', height: '32px', borderRadius: '50%', background: idx === 0 ? '#3b82f6' : '#1e293b', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: '900', color: '#ffffff', flexShrink: 0 }}>{idx + 1}</span>
                  <div style={{ display: 'flex', flexDirection: 'column', flex: 1 }}>
                    <span style={{ color: idx === 0 ? '#3b82f6' : '#e2e8f0', fontWeight: 'bold', fontSize: '0.95rem' }}>{item}</span>
                    <span style={{ color: '#94a3b8', fontSize: '0.75rem', marginTop: '0.25rem' }}>{RANKING_DESCRIPTIONS[item]}</span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <button 
                      disabled={idx === 0} 
                      onClick={(e) => { e.stopPropagation(); const newRank = [...answers.ranking]; const temp = newRank[idx-1]; newRank[idx-1] = newRank[idx]; newRank[idx] = temp; setAnswers(prev => ({ ...prev, ranking: newRank })); }}
                      style={{ background: 'none', border: '1px solid #334155', color: 'white', borderRadius: '4px', padding: '2px 8px', cursor: idx === 0 ? 'not-allowed' : 'pointer', opacity: idx === 0 ? 0.3 : 1 }}>▲</button>
                    <button 
                      disabled={idx === answers.ranking.length - 1} 
                      onClick={(e) => { e.stopPropagation(); const newRank = [...answers.ranking]; const temp = newRank[idx+1]; newRank[idx+1] = newRank[idx]; newRank[idx] = temp; setAnswers(prev => ({ ...prev, ranking: newRank })); }}
                      style={{ background: 'none', border: '1px solid #334155', color: 'white', borderRadius: '4px', padding: '2px 8px', cursor: idx === answers.ranking.length - 1 ? 'not-allowed' : 'pointer', opacity: idx === answers.ranking.length - 1 ? 0.3 : 1 }}>▼</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {qStep === 7 && (
          <div>
            <h3 style={{ marginBottom: '1.5rem', color: '#3b82f6' }}>Administrative Permissions (Soft Rules)</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
              {[ { key: 'threeMajors', label: 'Sequential Major Subjects (Limit)' }, { key: 'fourConsecutive', label: 'Maximum Consecutive Classes (Limit)' } ].map(p => (
                <div key={p.key} style={{ padding: '1.5rem', background: '#0f172a', borderRadius: '16px', border: '1px solid #334155', display: 'flex', alignItems: 'center', gap: '1rem' }}>
                  <div style={{ flex: 1 }}><p style={{ margin: 0, fontWeight: 'bold', color: '#e2e8f0' }}>Allow violations of: {p.label}</p></div>
                  <button onClick={() => setAnswers(prev => ({ ...prev, permissions: { ...prev.permissions, [p.key]: !prev.permissions[p.key] } }))}
                    style={{ padding: '0.75rem 1.5rem', borderRadius: '10px', background: answers.permissions[p.key] ? '#10b981' : '#1e293b', border: '1px solid #334155', color: 'white', cursor: 'pointer' }}>
                    {answers.permissions[p.key] ? 'YES (Allow)' : 'NO (Restrict)'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: '1rem', marginTop: '2.5rem' }}>
          {qStep > 1 && <button onClick={() => setQStep(prev => prev - 1)} style={{ flex: 1, padding: '1rem', borderRadius: '12px', background: '#334155', color: '#ffffff', border: 'none', cursor: 'pointer' }}>Back</button>}
          <button onClick={qStep === 7 ? () => onGenerate(answers) : () => setQStep(prev => prev + 1)} disabled={!isStepValid()}
            style={{ flex: 2, padding: '1rem', borderRadius: '12px', background: isStepValid() ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)' : '#334155', color: isStepValid() ? 'white' : '#64748b', border: 'none', cursor: isStepValid() ? 'pointer' : 'not-allowed' }}>
            {qStep === 7 ? 'Generate My Schedule' : 'Next Step'}
          </button>
        </div>
      </div>
    </div>
  );
}

// =============================================
// LOGIN COMPONENT
// =============================================
function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const navigate = useNavigate();

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      const res = await axiosObj.post('http://localhost:3000/api/sync-gbox', { email, password });
      if (res.status === 200) {
        navigate('/success');
      }
    } catch (err) {
      console.error(err);
      setTimeout(() => {
        setLoading(false);
        if (err.message.includes('Network Error')) {
          alert('Phase 1 is complete! Backend is not connected yet, tell me to proceed to Phase 2.');
        } else {
          alert('Login failed: ' + (err.response?.data?.error || err.message));
        }
      }, 2000);
    }
  };

  return (
    <div className="app-container">
      <h2>VLAD</h2>
      <form onSubmit={handleLogin}>
        <div className="input-group">
          <label>GBox Email</label>
          <input 
            type="email" 
            placeholder="you@gbox.adnu.edu.ph"
            required 
            value={email} 
            onChange={e => setEmail(e.target.value)} 
          />
        </div>
        <div className="input-group">
          <label>Password</label>
          <div className="password-wrapper" style={{ position: 'relative' }}>
            <input 
              type={showPassword ? "text" : "password"} 
              placeholder="••••••••"
              required 
              value={password} 
              onChange={e => setPassword(e.target.value)} 
              style={{ width: '100%', paddingRight: '40px' }}
            />
            <button 
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              style={{
                position: 'absolute',
                right: '10px',
                top: '50%',
                transform: 'translateY(-50%)',
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                fontSize: '1.2rem',
                padding: '5px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#64748b'
              }}
            >
              {showPassword ? '👁️' : '👁️‍🗨️'}
            </button>
          </div>
        </div>
        <button type="submit" className="login-btn">Login with Gbox</button>
      </form>

      {loading && (
        <div className="overlay">
          <div className="spinner"></div>
          <h3>Handshake in progress...</h3>
        </div>
      )}
    </div>
  );
}

// =============================================
// SUCCESS COMPONENT (Master Offerings List)
// =============================================
function Success() {
  const [scrapeStatus, setScrapeStatus] = useState('idle');
  const [progress, setProgress] = useState({ currentPage: 0, totalEntries: 0 });
  const [offerings, setOfferings] = useState([]);
  const [error, setError] = useState('');
  const [currentTablePage, setCurrentTablePage] = useState(1);
  const [lastScrapeTime, setLastScrapeTime] = useState(null);
  const [isFirstScrape, setIsFirstScrape] = useState(false);
  const audioRef = useRef(null);
  const rowsPerPage = 15;

  // New States for direct scheduling
  const [selectedSubjects, setSelectedSubjects] = useState([]);
  const [showQuestionnaire, setShowQuestionnaire] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [generatedSchedules, setGeneratedSchedules] = useState([]);
  const [viewMode, setViewMode] = useState('offerings'); // 'offerings' | 'results'
  const [activeScheduleIndex, setActiveScheduleIndex] = useState(0);
  const [userPreferences, setUserPreferences] = useState(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [showUnitWarning, setShowUnitWarning] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');

  // Audio Control: Regnum Dei Sync Music
  useEffect(() => {
    if (isFirstScrape && (scrapeStatus === 'scraping' || scrapeStatus === 'idle')) {
      if (!audioRef.current) {
        audioRef.current = new Audio('/regnum_dei.mp3');
        audioRef.current.loop = true;
        audioRef.current.volume = 0.5;
      }
      audioRef.current.play().catch(err => console.log('Audio playback pending user interaction:', err));
    }

    if (scrapeStatus === 'done' && audioRef.current && !audioRef.current.paused) {
      const fadeInterval = setInterval(() => {
        if (audioRef.current.volume > 0.05) {
          audioRef.current.volume -= 0.05;
        } else {
          audioRef.current.pause();
          audioRef.current.volume = 0.5;
          clearInterval(fadeInterval);
        }
      }, 150);
      return () => clearInterval(fadeInterval);
    }
  }, [isFirstScrape, scrapeStatus]);

  // On mount: try to load existing data, then start polling
  useEffect(() => {
    const loadCached = async () => {
      try {
        const res = await axiosObj.get('http://localhost:3000/api/scrape/data');
        if (res.data.offerings && res.data.offerings.length > 0) {
          setOfferings(res.data.offerings);
          setScrapeStatus('done');
        }
      } catch (err) {
        // No cached data
      }
    };
    loadCached();

    const checkStatus = async () => {
      try {
        const res = await axiosObj.get('http://localhost:3000/api/scrape/status');
        
        setProgress({ currentPage: res.data.currentPage, totalEntries: res.data.totalEntries });

        if (!res.data.lastScrapeTime) {
          setIsFirstScrape(true);
          if (res.data.status === 'scraping') {
            setScrapeStatus('scraping');
          } else {
            setScrapeStatus('idle');
          }
        } else {
          setIsFirstScrape(false);
          if (res.data.lastScrapeTime !== lastScrapeTime) {
            setLastScrapeTime(res.data.lastScrapeTime);
            try {
              const dataRes = await axiosObj.get('http://localhost:3000/api/scrape/data');
              if (dataRes.data.offerings && dataRes.data.offerings.length > 0) {
                setOfferings(dataRes.data.offerings);
                setScrapeStatus('done');
                setCurrentTablePage(prev => {
                  const newTotalPages = Math.ceil(dataRes.data.offerings.length / rowsPerPage);
                  return prev > newTotalPages ? 1 : prev;
                });
              }
            } catch (fetchErr) {
              // silent fail
            }
          }
        }

        if (res.data.status === 'error') {
          setError(res.data.error);
          setScrapeStatus('error');
        }
      } catch (err) {
        // Backend might not be ready yet
      }
    };

    checkStatus();
    const interval = setInterval(checkStatus, 2000);

    return () => clearInterval(interval);
  }, [lastScrapeTime]);

  const filteredOfferings = useMemo(() => {
    if (!searchTerm) return offerings;
    const term = searchTerm.toLowerCase();
    return offerings.filter(o => 
      (o.course_code || '').toLowerCase().includes(term) ||
      (o.title || '').toLowerCase().includes(term) ||
      (o.instructor || '').toLowerCase().includes(term)
    );
  }, [offerings, searchTerm]);

  useEffect(() => {
    setCurrentTablePage(1);
  }, [searchTerm]);

  const indexOfLastRow = currentTablePage * rowsPerPage;
  const indexOfFirstRow = indexOfLastRow - rowsPerPage;
  const currentRows = filteredOfferings.slice(indexOfFirstRow, indexOfLastRow);
  const totalPages = Math.ceil(filteredOfferings.length / rowsPerPage);

  const nextPage = () => {
    if (currentTablePage < totalPages) setCurrentTablePage(prev => prev + 1);
  };

  const prevPage = () => {
    if (currentTablePage > 1) setCurrentTablePage(prev => prev - 1);
  };

  const percentage = Math.min(100, Math.round((progress.totalEntries / 2000) * 100));

  const formatScrapeTime = (isoString) => {
    if (!isoString) return '';
    const date = new Date(isoString);
    return date.toLocaleString('en-US', {
      month: 'long', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true
    });
  };

  // Selection Logic
  const totalUnits = useMemo(() => {
    return selectedSubjects.reduce((sum, sub) => sum + (parseFloat(sub.units) || 0), 0);
  }, [selectedSubjects]);

  useEffect(() => {
    if (totalUnits >= 24 && !showUnitWarning) {
      alert('Warning: You have achieved 24 units.');
      setShowUnitWarning(true);
    } else if (totalUnits < 24) {
      setShowUnitWarning(false);
    }
  }, [totalUnits, showUnitWarning]);

  const toggleSubjectSelection = (offering) => {
    const isSelected = selectedSubjects.some(s => s.course_code === offering.course_code);
    if (isSelected) {
      setSelectedSubjects(prev => prev.filter(s => s.course_code !== offering.course_code));
    } else {
      setSelectedSubjects(prev => [...prev, {
        course_code: offering.course_code,
        title: offering.title,
        units: offering.units
      }]);
    }
  };

  const handleGenerate = async (answers) => {
    setIsGenerating(true);
    setShowQuestionnaire(false);
    setError('');
    try {
      const res = await axiosObj.post('http://localhost:3000/api/kaizen/generate', {
        answers,
        advisedSubjects: selectedSubjects.map(s => s.course_code)
      });
      setGeneratedSchedules(res.data.schedules);
      setUserPreferences(answers);
      setActiveScheduleIndex(0);
      setViewMode('results');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      const errorMsg = err.response?.data?.error || 'Failed to generate schedules';
      const errorDetails = err.response?.data?.details || '';
      setError(errorMsg + (errorDetails ? ' — ' + errorDetails : ''));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setIsGenerating(false);
    }
  };

  const handleDownload = async () => {
    setIsDownloading(true);
    try {
      await downloadScheduleAsPNG('weekly-calendar-capture', `AdNU_Schedule_Option_${activeScheduleIndex + 1}.png`);
    } catch (err) {
      console.error(err);
      alert('Failed to generate Image. Please try again.');
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <div className="success-container" style={{ padding: '2rem', maxWidth: '1400px', margin: '0 auto', display: 'block', height: 'auto', minHeight: '100vh' }}>
      
      {/* ===== INITIALIZING / SYNCING SCREEN ===== */}
      {(scrapeStatus === 'scraping' || scrapeStatus === 'idle') && offerings.length === 0 && (
        <div className="first-scrape-layout">
          <div className="scrape-loading-panel">
            <div className="scrape-loader-icon">
              <div className="scrape-ring"></div>
              <div className="scrape-ring-inner"></div>
              <span className="scrape-percentage-text" style={{ fontSize: '2rem' }}>
                {scrapeStatus === 'scraping' ? `${percentage}%` : '⏳'}
              </span>
            </div>
            <h2 style={{ fontSize: '1.8rem', fontWeight: 800, margin: '1.5rem 0 0.5rem', letterSpacing: '-0.5px' }}>
              {scrapeStatus === 'scraping' 
                ? (percentage < 100 ? 'Syncing MyAdNU Offerings' : 'Preparing your data...')
                : 'Initializing Scraper'}
            </h2>
            <p style={{ color: '#94a3b8', fontSize: '1rem', margin: 0 }}>
              {scrapeStatus === 'scraping' 
                ? (percentage >= 100 ? 'I am preparing the data from MyAdNU' : `${progress.totalEntries} entries captured...`)
                : 'Waiting for the engine to begin...'}
            </p>
            {scrapeStatus === 'scraping' && (
              <div className="scrape-progress-track" style={{ marginTop: '1.5rem' }}>
                <div className="scrape-progress-fill" style={{ width: `${percentage}%` }}></div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===== ERROR STATE ===== */}
      {scrapeStatus === 'error' && (
        <div style={{ textAlign: 'center', marginTop: '4rem', color: '#f87171' }}>
          <div style={{ fontSize: '4rem', marginBottom: '1rem' }}>❌</div>
          <h3 style={{ fontSize: '1.5rem' }}>Scraping Error</h3>
          <p style={{ color: '#ef4444' }}>{error}</p>
        </div>
      )}

      {/* ===== AFTER FIRST SCRAPE: Data Table / Results ===== */}
      {!isFirstScrape && offerings.length > 0 && (
        <div style={{ color: 'white', width: '100%' }}>
          
          {/* Main Layout: Conditional based on viewMode */}
          {viewMode === 'results' ? (
            <div style={{ animation: 'fadeInUp 0.5s ease-out' }}>
              
              {/* Results Header */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2rem' }}>
                <div>
                  <h1 style={{ fontSize: '2rem', fontWeight: 800, margin: '0 0 0.25rem', color: '#e2e8f0' }}>
                    Personalized Schedules
                  </h1>
                  <p style={{ color: '#64748b', fontSize: '0.9rem', margin: 0 }}>
                    Found {generatedSchedules.length} conflict-free variations for selected subjects
                  </p>
                </div>
                <div style={{ display: 'flex', gap: '1rem' }}>
                  <button 
                    onClick={handleDownload} 
                    disabled={isDownloading}
                    className="page-btn" 
                    style={{ 
                      background: isDownloading ? '#475569' : '#10b981', 
                      color: '#ffffff',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                      border: 'none',
                      cursor: 'pointer'
                    }}
                  >
                    {isDownloading ? '⏳ Generating...' : '📥 Download PNG'}
                  </button>
                  <button onClick={() => setViewMode('offerings')} className="page-btn" style={{ background: '#334155', color: '#ffffff', border: 'none', cursor: 'pointer' }}>Back to Offerings</button>
                </div>
              </div>

              {error && (
                <div style={{ padding: '1rem', background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', borderRadius: '12px', color: '#ef4444', marginBottom: '2rem' }}>
                  <strong>Error generating schedules:</strong> {error}
                </div>
              )}

              <div className="main-offerings-layout">
                {/* Left: Schedule Details, Tabs and Weekly Calendar Grid */}
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
                  
                  {/* Option Selection Tabs */}
                  <div style={{ display: 'flex', gap: '0.75rem', overflowX: 'auto', padding: '0.5rem 0' }}>
                    {generatedSchedules.map((res, idx) => {
                      const pct = res.matchPercentage ?? Math.round(res.totalScore);
                      const pctColor = pct >= 80 ? '#10b981' : pct >= 60 ? '#3b82f6' : '#ef4444';
                      const isAct = activeScheduleIndex === idx;
                      return (
                        <button
                          key={idx}
                          onClick={() => setActiveScheduleIndex(idx)}
                          style={{
                            padding: '0.75rem 1.25rem',
                            background: isAct ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)' : '#0f172a',
                            border: `1px solid ${isAct ? '#3b82f6' : '#334155'}`,
                            borderRadius: '12px',
                            color: '#ffffff',
                            cursor: 'pointer',
                            transition: 'all 0.2s',
                            flexShrink: 0,
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            gap: '0.25rem',
                            minWidth: '110px',
                            boxShadow: isAct ? '0 4px 12px rgba(59, 130, 246, 0.3)' : 'none'
                          }}
                        >
                          <span style={{ fontSize: '0.75rem', opacity: 0.7, fontWeight: 'bold' }}>Option #{idx + 1}</span>
                          <span style={{ fontSize: '1rem', fontWeight: '900', color: isAct ? 'white' : pctColor }}>
                            {pct}% Match
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Scored Metrics Breakdown */}
                  {generatedSchedules[activeScheduleIndex] && (() => {
                    const active = generatedSchedules[activeScheduleIndex];
                    const bd = active.breakdown || {};
                    const dims = [
                      { label: '🕐 Time Preference', value: bd.timePct },
                      { label: '👨‍🏫 Professor Match', value: bd.profPct },
                      { label: '📊 Cognitive Load', value: bd.stressPct },
                      { label: '📐 Compactness', value: bd.gapPct },
                      { label: '✅ Free Days', value: bd.compliancePct },
                    ];
                    return (
                      <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                        {dims.map((d, i) => {
                          const barColor = d.value >= 80 ? '#10b981' : d.value >= 60 ? '#3b82f6' : '#ef4444';
                          return (
                            <div key={i} style={{ flex: '1 1 140px', background: '#0f172a', borderRadius: '10px', padding: '0.75rem 1rem', border: '1px solid #334155' }}>
                              <div style={{ fontSize: '0.7rem', color: '#94a3b8', marginBottom: '0.4rem' }}>{d.label}</div>
                              <div style={{ fontSize: '1.1rem', fontWeight: '800', color: barColor, marginBottom: '0.4rem' }}>{d.value}%</div>
                              <div style={{ height: '4px', background: '#1e293b', borderRadius: '2px', overflow: 'hidden' }}>
                                <div style={{ width: `${d.value}%`, height: '100%', background: barColor, borderRadius: '2px' }} />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}

                  {/* Calendar view */}
                  {generatedSchedules[activeScheduleIndex] && (
                    <WeeklyCalendar id="weekly-calendar-capture" schedule={generatedSchedules[activeScheduleIndex].schedule} />
                  )}
                </div>

                {/* Right: AI Advisor panel */}
                <div className="sidebar-layout">
                  {generatedSchedules[activeScheduleIndex] && (
                    <ScheduleAIAdvisor 
                      schedule={generatedSchedules[activeScheduleIndex]} 
                      preferences={userPreferences} 
                      matchScore={generatedSchedules[activeScheduleIndex]?.matchPercentage ?? Math.round(generatedSchedules[activeScheduleIndex]?.totalScore)}
                    />
                  )}
                </div>
              </div>

            </div>
          ) : (
            <div>
              {/* Offerings Header */}
              <div style={{ marginBottom: '1.5rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.5rem' }}>
                  <div>
                    <h1 style={{ fontSize: '2rem', fontWeight: 800, margin: '0 0 0.25rem', color: '#e2e8f0' }}>
                      ADNU Course Offerings
                    </h1>
                    <p style={{ color: '#64748b', fontSize: '0.9rem', margin: 0 }}>
                      As of {formatScrapeTime(lastScrapeTime)} &bull; {offerings.length} entries
                    </p>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', alignItems: 'flex-end' }}>
                    <button 
                      onClick={() => window.location.href = '/kaizen'}
                      className="login-btn"
                      style={{ 
                        marginTop: 0, 
                        padding: '0.75rem 1.5rem', 
                        background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)', 
                        whiteSpace: 'nowrap', 
                        maxWidth: '350px', 
                        fontSize: '0.95rem',
                        boxShadow: '0 4px 15px rgba(217, 119, 6, 0.3)',
                        cursor: 'pointer'
                      }}
                    >
                      Go to advisement
                    </button>
                  </div>
                </div>
              </div>
              
              {/* Search Bar */}
              <div style={{ marginBottom: '1.5rem', display: 'flex', gap: '1rem', alignItems: 'center' }}>
                <div style={{ position: 'relative', flex: 1, maxWidth: '500px' }}>
                  <input
                    type="text"
                    placeholder="Search subject code, title, or instructor..."
                    value={searchTerm}
                    onChange={e => setSearchTerm(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '0.75rem 1rem 0.75rem 2.5rem',
                      borderRadius: '10px',
                      background: '#1e293b',
                      border: '1px solid #334155',
                      color: 'white',
                      fontSize: '0.9rem',
                      outline: 'none',
                      transition: 'border-color 0.2s',
                      boxSizing: 'border-box'
                    }}
                  />
                  <span style={{ position: 'absolute', left: '0.9rem', top: '50%', transform: 'translateY(-50%)', color: '#64748b', fontSize: '1rem', userSelect: 'none' }}>🔍</span>
                  {searchTerm && (
                    <button 
                      onClick={() => setSearchTerm('')} 
                      style={{ position: 'absolute', right: '0.9rem', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: '1.1rem', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    >
                      ×
                    </button>
                  )}
                </div>
                {searchTerm && (
                  <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>
                    Found {filteredOfferings.length} result(s)
                  </div>
                )}
              </div>

              {/* Master Layout: Table + Sidebar */}
              <div style={{ display: 'flex', gap: '2rem', alignItems: 'flex-start' }}>
                {/* Left: Table and Pagination */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '1rem', marginBottom: '1rem' }}>
                    <button 
                      onClick={prevPage} 
                      disabled={currentTablePage === 1}
                      className="page-btn"
                    >
                      Previous
                    </button>
                    <span style={{ fontSize: '0.9rem', color: '#94a3b8' }}>
                      Page {currentTablePage} of {totalPages}
                    </span>
                    <button 
                      onClick={nextPage} 
                      disabled={currentTablePage === totalPages}
                      className="page-btn"
                    >
                      Next
                    </button>
                  </div>

                  <div style={{ overflowX: 'auto', background: '#1e293b', borderRadius: '12px', padding: '1rem', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', minWidth: '800px' }}>
                      <thead>
                        <tr style={{ borderBottom: '2px solid #334155' }}>
                          <th style={{ padding: '12px', width: '50px', textAlign: 'center' }}>Select</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontWeight: '600', fontSize: '0.85rem', textTransform: 'uppercase' }}>Subject Code</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontWeight: '600', fontSize: '0.85rem', textTransform: 'uppercase' }}>Subject</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontWeight: '600', fontSize: '0.85rem', textTransform: 'uppercase', textAlign: 'center' }}>Units</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontWeight: '600', fontSize: '0.85rem', textTransform: 'uppercase' }}>Section</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontWeight: '600', fontSize: '0.85rem', textTransform: 'uppercase' }}>Day-Time</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontWeight: '600', fontSize: '0.85rem', textTransform: 'uppercase' }}>Room</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontWeight: '600', fontSize: '0.85rem', textTransform: 'uppercase' }}>Instructor</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontWeight: '600', fontSize: '0.85rem', textTransform: 'uppercase', textAlign: 'center' }}>Open Slots</th>
                        </tr>
                      </thead>
                      <tbody>
                        {currentRows.map((off, idx) => {
                          const isSelected = selectedSubjects.some(s => s.course_code === off.course_code);
                          return (
                            <tr 
                              key={idx} 
                              style={{ 
                                borderBottom: '1px solid #334155', 
                                transition: 'background 0.2s',
                                background: isSelected ? 'rgba(59, 130, 246, 0.1)' : 'transparent'
                              }} 
                              className="table-row-hover"
                            >
                              <td style={{ padding: '12px', textAlign: 'center' }}>
                                <input 
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => toggleSubjectSelection(off)}
                                  style={{ width: '16px', height: '16px', cursor: 'pointer' }}
                                />
                              </td>
                              <td style={{ padding: '12px', fontSize: '0.95rem', fontWeight: '600' }}>{off.course_code}</td>
                              <td style={{ padding: '12px', fontSize: '0.95rem' }}>{off.title}</td>
                              <td style={{ padding: '12px', fontSize: '0.95rem', textAlign: 'center' }}>{off.units}</td>
                              <td style={{ padding: '12px', fontSize: '0.95rem' }}>{off.section}</td>
                              <td style={{ padding: '12px', fontSize: '0.95rem' }}>{off.schedule_raw}</td>
                              <td style={{ padding: '12px', fontSize: '0.95rem' }}>{off.room}</td>
                              <td style={{ padding: '12px', fontSize: '0.95rem' }}>{off.instructor}</td>
                              <td style={{ padding: '12px', fontSize: '0.95rem', textAlign: 'center', fontWeight: 'bold', color: off.open_slots === 'CLOSED' ? '#ef4444' : '#10b981' }}>
                                {off.open_slots}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Right: Sidebar Selection Panel */}
                <div style={{ width: '360px', display: 'flex', flexDirection: 'column', gap: '1rem', position: 'sticky', top: '2rem' }}>
                  
                  {/* Sidebar Header Container */}
                  <div style={{ 
                    background: 'linear-gradient(135deg, #1e293b 0%, #0f172a 100%)', 
                    borderRadius: '16px', 
                    padding: '1.25rem', 
                    border: '1px solid #334155',
                    boxShadow: '0 10px 15px -3px rgba(0, 0, 0, 0.1)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '1rem'
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.9rem', color: '#94a3b8', fontWeight: 'bold' }}>Total Units Selected:</span>
                      <span style={{ fontSize: '1.2rem', fontWeight: '800', color: totalUnits >= 24 ? '#f59e0b' : '#3b82f6' }}>
                        {totalUnits} / 24
                      </span>
                    </div>
                    {totalUnits >= 24 && (
                      <div style={{ background: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.3)', color: '#f59e0b', fontSize: '0.8rem', padding: '0.5rem', borderRadius: '8px', textAlign: 'center', fontWeight: '600' }}>
                        ⚠️ You have hit/exceeded the 24 unit load limit!
                      </div>
                    )}
                    <button 
                      onClick={() => selectedSubjects.length > 0 && setShowQuestionnaire(true)}
                      disabled={selectedSubjects.length === 0 || isGenerating}
                      className="login-btn kaizen-btn"
                      style={{ 
                        marginTop: 0, 
                        padding: '0.75rem 1.25rem', 
                        background: selectedSubjects.length > 0 
                          ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)' 
                          : 'linear-gradient(135deg, #334155 0%, #1e293b 100%)', 
                        whiteSpace: 'nowrap', 
                        width: '100%', 
                        fontSize: '0.95rem',
                        cursor: selectedSubjects.length > 0 ? 'pointer' : 'default',
                        opacity: selectedSubjects.length > 0 ? 1 : 0.6,
                        textAlign: 'center',
                        lineHeight: '1.4',
                        border: selectedSubjects.length > 0 ? '1px solid #3b82f6' : '1px solid #475569',
                        borderRadius: '10px',
                        color: selectedSubjects.length > 0 ? '#ffffff' : '#94a3b8',
                        fontWeight: 'bold',
                        boxShadow: selectedSubjects.length > 0 ? '0 4px 12px rgba(59, 130, 246, 0.3)' : 'none'
                      }}
                    >
                      {isGenerating ? 'Generating...' : 'Make a personalized schedule now'}
                    </button>
                  </div>

                  {/* Sidebar Selection List */}
                  <div style={{ 
                    background: 'rgba(15, 23, 42, 0.5)', 
                    borderRadius: '16px', 
                    border: '1px dashed #334155', 
                    minHeight: '400px', 
                    padding: '1.5rem', 
                    display: 'flex', 
                    flexDirection: 'column', 
                    alignItems: 'center',
                    gap: '1rem'
                  }}>
                    <h3 style={{ margin: 0, fontSize: '0.9rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '1px', alignSelf: 'flex-start' }}>Selection List</h3>
                    
                    {selectedSubjects.length === 0 ? (
                      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', textAlign: 'center', padding: '2rem 0' }}>
                        <div style={{ fontSize: '3rem', marginBottom: '1.5rem', opacity: 0.2 }}>📋</div>
                        <p style={{ color: '#64748b', fontSize: '0.9rem', lineHeight: '1.6' }}>
                          Check the box next to course offerings in the table to add them to your personalized scheduler.
                        </p>
                      </div>
                    ) : (
                      <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                        {selectedSubjects.map((sub, i) => (
                          <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#1e293b', border: '1px solid #334155', borderRadius: '10px', padding: '0.75rem 1rem' }}>
                            <div style={{ minWidth: 0, flex: 1, marginRight: '0.5rem' }}>
                              <div style={{ fontSize: '0.9rem', fontWeight: 'bold', color: '#f8fafc', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {sub.course_code}
                              </div>
                              <div style={{ fontSize: '0.75rem', color: '#94a3b8', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {sub.title} ({sub.units} u)
                              </div>
                            </div>
                            <button 
                              onClick={() => setSelectedSubjects(prev => prev.filter(s => s.course_code !== sub.course_code))}
                              style={{ background: '#ef4444', border: 'none', color: 'white', padding: '4px 8px', borderRadius: '6px', fontSize: '0.7rem', cursor: 'pointer' }}
                            >
                              Remove
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

            </div>
          )}

        </div>
      )}

      {/* ===== QUESTIONNAIRE MODAL ===== */}
      {showQuestionnaire && (
        <SchedulerQuestionnaire 
          advisedSubjects={selectedSubjects} 
          offerings={offerings}
          onGenerate={handleGenerate}
          onCancel={() => setShowQuestionnaire(false)}
        />
      )}
    </div>
  );
}

// =============================================
// KAIZEN COMPONENT (Portal Data Scraper & Planner)
// =============================================
function Kaizen() {
  const [kaizenStatus, setKaizenStatus] = useState('idle');
  const [advisedSubjects, setAdvisedSubjects] = useState([]);
  const [electiveOptions, setElectiveOptions] = useState([]);
  const [lastScrapeTime, setLastScrapeTime] = useState(null);
  const [error, setError] = useState('');

  // Scheduling states
  const [showQuestionnaire, setShowQuestionnaire] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [generatedSchedules, setGeneratedSchedules] = useState([]);
  const [viewMode, setViewMode] = useState('kaizen'); // 'kaizen' | 'results'
  const [activeScheduleIndex, setActiveScheduleIndex] = useState(0);
  const [userPreferences, setUserPreferences] = useState(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [offerings, setOfferings] = useState([]);

  // Load local offerings for questionnaire professor mappings
  useEffect(() => {
    const loadOfferings = async () => {
      try {
        const res = await axiosObj.get('http://localhost:3000/api/scrape/data');
        if (res.data.offerings) {
          setOfferings(res.data.offerings);
        }
      } catch (err) {
        // silent fail
      }
    };
    loadOfferings();
  }, []);

  const formatScrapeTime = (isoString) => {
    if (!isoString) return '';
    const date = new Date(isoString);
    return date.toLocaleString('en-US', {
      month: 'long', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true
    });
  };

  const startKaizen = async () => {
    try {
      setError('');
      setKaizenStatus('authenticating');
      await axiosObj.post('http://localhost:3000/api/kaizen/start');
      pollKaizenStatus();
    } catch (err) {
      setError(err.response?.data?.error || err.message);
      setKaizenStatus('error');
    }
  };

  const pollKaizenStatus = () => {
    const interval = setInterval(async () => {
      try {
        const res = await axiosObj.get('http://localhost:3000/api/kaizen/status');
        setKaizenStatus(res.data.status);
        if (res.data.status === 'done') {
          clearInterval(interval);
          fetchKaizenData();
        } else if (res.data.status === 'error') {
          clearInterval(interval);
          setError(res.data.error);
        }
      } catch (err) {
        clearInterval(interval);
        setKaizenStatus('error');
        setError(err.message);
      }
    }, 2000);
  };

  const fetchKaizenData = async () => {
    try {
      const res = await axiosObj.get('http://localhost:3000/api/kaizen/data');
      if (res.data.advisedSubjects.length > 0 || res.data.electiveOptions.length > 0) {
        setAdvisedSubjects(res.data.advisedSubjects);
        setElectiveOptions(res.data.electiveOptions);
        setLastScrapeTime(res.data.lastScrapeTime);
        setKaizenStatus('done');
      }
    } catch (err) {
      if (err.response && err.response.status !== 404) {
        setError('Failed to fetch KAIZEN data');
      }
    }
  };

  useEffect(() => {
    fetchKaizenData();
  }, []);

  const handleGenerate = async (answers) => {
    setIsGenerating(true);
    setShowQuestionnaire(false);
    setError('');
    try {
      const res = await axiosObj.post('http://localhost:3000/api/kaizen/generate', {
        answers,
        advisedSubjects: advisedSubjects
      });
      setGeneratedSchedules(res.data.schedules);
      setUserPreferences(answers);
      setActiveScheduleIndex(0);
      setViewMode('results');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      const errorMsg = err.response?.data?.error || 'Failed to generate schedules';
      const errorDetails = err.response?.data?.details || '';
      setError(errorMsg + (errorDetails ? ' — ' + errorDetails : ''));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setIsGenerating(false);
    }
  };

  const handleDownload = async () => {
    setIsDownloading(true);
    try {
      await downloadScheduleAsPNG('weekly-calendar-capture', `AdNU_Schedule_Option_${activeScheduleIndex + 1}.png`);
    } catch (err) {
      console.error(err);
      alert('Failed to generate Image. Please try again.');
    } finally {
      setIsDownloading(false);
    }
  };

  const statusDescriptions = {
    authenticating: '🔐 Awaiting Manual Login in the Portal Window...',
    scraping_advisement: '📂 Syncing Advised Subjects...',
    scraping_curriculum: '📑 Indexing Elective Options...',
  };

  return (
    <div style={{ padding: '2rem', maxWidth: '1200px', margin: '0 auto', minHeight: '100vh', color: 'white' }}>
      
      {/* Conditionally render results or primary Kaizen page */}
      {viewMode === 'results' ? (
        <div style={{ animation: 'fadeInUp 0.5s ease-out' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2rem' }}>
            <div>
              <h1 style={{ fontSize: '2rem', fontWeight: 800, margin: '0 0 0.25rem', color: '#e2e8f0' }}>
                Kaizen AI Schedules
              </h1>
              <p style={{ color: '#64748b', fontSize: '0.9rem', margin: 0 }}>
                Generated from your portal's advised courses list
              </p>
            </div>
            <div style={{ display: 'flex', gap: '1rem' }}>
              <button 
                onClick={handleDownload} 
                disabled={isDownloading}
                className="page-btn" 
                style={{ 
                  background: isDownloading ? '#475569' : '#10b981', 
                  color: '#ffffff',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  border: 'none',
                  cursor: 'pointer'
                }}
              >
                {isDownloading ? '⏳ Generating...' : '📥 Download PNG'}
              </button>
              <button onClick={() => setViewMode('kaizen')} className="page-btn" style={{ background: '#334155', color: '#ffffff', border: 'none', cursor: 'pointer' }}>Back to Kaizen</button>
            </div>
          </div>

          {error && (
            <div style={{ padding: '1rem', background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', borderRadius: '12px', color: '#ef4444', marginBottom: '2rem' }}>
              <strong>Error generating schedules:</strong> {error}
            </div>
          )}

          <div className="main-offerings-layout">
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
              <div style={{ display: 'flex', gap: '0.75rem', overflowX: 'auto', padding: '0.5rem 0' }}>
                {generatedSchedules.map((res, idx) => {
                  const pct = res.matchPercentage ?? Math.round(res.totalScore);
                  const pctColor = pct >= 80 ? '#10b981' : pct >= 60 ? '#3b82f6' : '#ef4444';
                  const isAct = activeScheduleIndex === idx;
                  return (
                    <button
                      key={idx}
                      onClick={() => setActiveScheduleIndex(idx)}
                      style={{
                        padding: '0.75rem 1.25rem',
                        background: isAct ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)' : '#0f172a',
                        border: `1px solid ${isAct ? '#3b82f6' : '#334155'}`,
                        borderRadius: '12px',
                        color: '#ffffff',
                        cursor: 'pointer',
                        transition: 'all 0.2s',
                        flexShrink: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: '0.25rem',
                        minWidth: '110px'
                      }}
                    >
                      <span style={{ fontSize: '0.75rem', opacity: 0.7, fontWeight: 'bold' }}>Option #{idx + 1}</span>
                      <span style={{ fontSize: '1rem', fontWeight: '900', color: isAct ? 'white' : pctColor }}>
                        {pct}% Match
                      </span>
                    </button>
                  );
                })}
              </div>

              {generatedSchedules[activeScheduleIndex] && (() => {
                const active = generatedSchedules[activeScheduleIndex];
                const bd = active.breakdown || {};
                const dims = [
                  { label: '🕐 Time Preference', value: bd.timePct },
                  { label: '👨‍🏫 Professor Match', value: bd.profPct },
                  { label: '📊 Cognitive Load', value: bd.stressPct },
                  { label: '📐 Compactness', value: bd.gapPct },
                  { label: '✅ Free Days', value: bd.compliancePct },
                ];
                return (
                  <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                    {dims.map((d, i) => {
                      const barColor = d.value >= 80 ? '#10b981' : d.value >= 60 ? '#3b82f6' : '#ef4444';
                      return (
                        <div key={i} style={{ flex: '1 1 140px', background: '#0f172a', borderRadius: '10px', padding: '0.75rem 1rem', border: '1px solid #334155' }}>
                          <div style={{ fontSize: '0.7rem', color: '#94a3b8', marginBottom: '0.4rem' }}>{d.label}</div>
                          <div style={{ fontSize: '1.1rem', fontWeight: '800', color: barColor, marginBottom: '0.4rem' }}>{d.value}%</div>
                          <div style={{ height: '4px', background: '#1e293b', borderRadius: '2px', overflow: 'hidden' }}>
                            <div style={{ width: `${d.value}%`, height: '100%', background: barColor, borderRadius: '2px' }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}

              {generatedSchedules[activeScheduleIndex] && (
                <WeeklyCalendar id="weekly-calendar-capture" schedule={generatedSchedules[activeScheduleIndex].schedule} />
              )}
            </div>

            <div className="sidebar-layout">
              {generatedSchedules[activeScheduleIndex] && (
                <ScheduleAIAdvisor 
                  schedule={generatedSchedules[activeScheduleIndex]} 
                  preferences={userPreferences} 
                  matchScore={generatedSchedules[activeScheduleIndex]?.matchPercentage ?? Math.round(generatedSchedules[activeScheduleIndex]?.totalScore)}
                />
              )}
            </div>
          </div>
        </div>
      ) : (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2rem' }}>
            <div>
              <h1 style={{ fontSize: '2.5rem', fontWeight: 800, margin: 0, background: 'linear-gradient(135deg, #f59e0b, #d97706)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>KAIZEN</h1>
              <p style={{ color: '#64748b', margin: '0.5rem 0' }}>
                {lastScrapeTime ? `Your advisement as of ${formatScrapeTime(lastScrapeTime)}` : 'The Intelligent Schedule Architect'}
              </p>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', alignItems: 'flex-end' }}>
              <button 
                onClick={() => window.location.href = '/success'} 
                className="login-btn"
                style={{ 
                  marginTop: 0, 
                  padding: '0.75rem 1.5rem', 
                  background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)', 
                  whiteSpace: 'nowrap', 
                  maxWidth: '350px', 
                  fontSize: '0.95rem',
                  boxShadow: '0 4px 15px rgba(245, 158, 11, 0.3)',
                  cursor: 'pointer'
                }}
              >
                Go to Offerings
              </button>
            </div>
          </div>

          {kaizenStatus === 'idle' && (
            <div className="portal-init">
              <div className="portal-card" style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '20px', padding: '3rem', textAlign: 'center', boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)' }}>
                <div style={{ fontSize: '4rem', marginBottom: '1rem' }}>🏛️</div>
                <h2 style={{ fontSize: '2rem', marginBottom: '1rem' }}>Initialize Student Portal</h2>
                <p style={{ color: '#94a3b8', maxWidth: '500px', margin: '0 auto 2rem' }}>
                  We need to sync your latest advisement and curriculum data. Click below to open the secure login portal.
                </p>
                <button className="login-btn" onClick={startKaizen} style={{ maxWidth: '400px', fontSize: '1.2rem', padding: '1.2rem', background: 'linear-gradient(135deg, #f59e0b, #d97706)', cursor: 'pointer' }}>
                  Open Secure Login Portal
                </button>
              </div>
            </div>
          )}

          {kaizenStatus === 'authenticating' && (
            <div className="portal-active" style={{ textAlign: 'center', padding: '4rem 0' }}>
              <div className="pulse-container" style={{ position: 'relative', width: '200px', height: '200px', margin: '0 auto 2rem' }}>
                <div className="pulse-ring"></div>
                <div className="portal-icon" style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', fontSize: '5rem' }}>🌐</div>
              </div>
              <h2 style={{ fontSize: '2rem', marginBottom: '1rem' }}>Portal Connection Active</h2>
              <p style={{ color: '#94a3b8', fontSize: '1.2rem', maxWidth: '600px', margin: '0 auto' }}>
                Please log in to the **College Portal** window that just opened. 
                The system is watching for your successful login to start the scrape.
              </p>
              <div style={{ marginTop: '2rem', padding: '1rem', background: '#0f172a', borderRadius: '12px', display: 'inline-block', border: '1px solid #1e293b' }}>
                <span style={{ color: '#f59e0b', fontWeight: 'bold' }}>STATUS:</span> {statusDescriptions[kaizenStatus]}
              </div>
            </div>
          )}

          {(kaizenStatus === 'scraping_advisement' || kaizenStatus === 'scraping_curriculum') && (
            <div className="scraping-active" style={{ textAlign: 'center', padding: '4rem 0' }}>
              <div className="loader-orbit" style={{ margin: '0 auto 3rem' }}>
                <div className="orbit-ring"></div>
                <div className="orbit-planet"></div>
                <div className="orbit-core">K</div>
              </div>
              <h2 style={{ fontSize: '2.5rem', fontWeight: 900, marginBottom: '0.5rem', letterSpacing: '-1px' }}>SYNCHRONIZING DATA</h2>
              <p style={{ color: '#f59e0b', fontWeight: 600, fontSize: '1.1rem', textTransform: 'uppercase', letterSpacing: '2px' }}>
                {statusDescriptions[kaizenStatus]}
              </p>
              <div style={{ width: '100%', maxWidth: '400px', background: '#1e293b', height: '6px', borderRadius: '3px', margin: '2rem auto', overflow: 'hidden' }}>
                <div className="loading-progress-bar"></div>
              </div>
            </div>
          )}

          {kaizenStatus === 'error' && (
            <div style={{ textAlign: 'center', marginTop: '2rem', color: '#f87171' }}>
              <div style={{ fontSize: '4rem', marginBottom: '1rem' }}>❌</div>
              <h3 style={{ fontSize: '1.5rem' }}>Connection Interrupted</h3>
              <p style={{ color: '#ef4444' }}>{error}</p>
              <button className="login-btn" onClick={() => { setKaizenStatus('idle'); setError(''); }} style={{ marginTop: '1.5rem', background: '#ef4444', maxWidth: '200px', cursor: 'pointer' }}>Reconnect Portal</button>
            </div>
          )}

          {kaizenStatus === 'done' && (
            <div style={{ display: 'flex', gap: '2rem', alignItems: 'flex-start', marginTop: '2rem' }}>
              <div style={{ flex: 1 }}>
                
                {/* Advised Subjects Container */}
                <div style={{ background: '#1e293b', padding: '1.5rem', borderRadius: '16px', border: '1px solid #334155', marginBottom: '3rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.5rem' }}>
                    <div style={{ padding: '0.5rem', background: '#0f172a', borderRadius: '8px' }}>✅</div>
                    <h2 style={{ fontSize: '1.5rem', fontWeight: 700, margin: 0 }}>Advised Subjects</h2>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
                    {advisedSubjects.map((sub, i) => (
                      <div key={i} style={{ padding: '0.75rem 1.25rem', background: '#0f172a', borderRadius: '10px', border: '1px solid #1e293b', fontWeight: 600, color: '#f59e0b', fontSize: '1.1rem' }}>
                        {sub}
                      </div>
                    ))}
                  </div>
                </div>

                {/* Electives Table */}
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.5rem' }}>
                    <div style={{ padding: '0.5rem', background: '#0f172a', borderRadius: '8px' }}>📚</div>
                    <h2 style={{ fontSize: '1.5rem', fontWeight: 700, margin: 0 }}>Curriculum & Electives</h2>
                  </div>
                  <div style={{ overflowX: 'auto', background: '#1e293b', borderRadius: '12px', padding: '1rem', border: '1px solid #334155' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
                      <thead>
                        <tr style={{ borderBottom: '2px solid #334155' }}>
                          <th style={{ padding: '12px', color: '#94a3b8', fontSize: '0.8rem', textTransform: 'uppercase' }}>No</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontSize: '0.8rem', textTransform: 'uppercase' }}>Code</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontSize: '0.8rem', textTransform: 'uppercase' }}>Title</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontSize: '0.8rem', textTransform: 'uppercase' }}>Units</th>
                          <th style={{ padding: '12px', color: '#94a3b8', fontSize: '0.8rem', textTransform: 'uppercase' }}>Credited</th>
                        </tr>
                      </thead>
                      <tbody>
                        {electiveOptions.map((opt, i) => (
                          <tr key={i} style={{ borderBottom: '1px solid #334155' }}>
                            <td style={{ padding: '12px' }}>{opt.no}</td>
                            <td style={{ padding: '12px', fontWeight: 600 }}>{opt.subject_code}</td>
                            <td style={{ padding: '12px' }}>{opt.subject_title}</td>
                            <td style={{ padding: '12px', textAlign: 'center' }}>{opt.units}</td>
                            <td style={{ padding: '12px', textAlign: 'center' }}>{opt.credited}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

              </div>

              {/* Sidebar trigger */}
              <div style={{ width: '360px', position: 'sticky', top: '2rem' }}>
                <button 
                  onClick={() => advisedSubjects.length > 0 && setShowQuestionnaire(true)}
                  disabled={advisedSubjects.length === 0 || isGenerating}
                  className="login-btn kaizen-btn"
                  style={{ 
                    marginTop: 0, 
                    padding: '1rem 1.25rem', 
                    background: advisedSubjects.length > 0 
                      ? 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)' 
                      : 'linear-gradient(135deg, #64748b 0%, #475569 100%)', 
                    whiteSpace: 'nowrap', 
                    width: '100%', 
                    fontSize: '1rem',
                    cursor: advisedSubjects.length > 0 ? 'pointer' : 'default',
                    opacity: advisedSubjects.length > 0 ? 1 : 0.6,
                    textAlign: 'center',
                    lineHeight: '1.4',
                    border: 'none',
                    borderRadius: '12px',
                    color: 'white',
                    fontWeight: 'bold',
                    boxShadow: advisedSubjects.length > 0 ? '0 4px 15px rgba(217, 119, 6, 0.3)' : 'none'
                  }}
                >
                  {isGenerating ? 'Generating...' : 'Make a personalized schedule now'}
                </button>
                <p style={{ color: '#64748b', fontSize: '0.85rem', marginTop: '1rem', textAlign: 'center' }}>
                  * Based on your portal-advised subjects and offerings.
                </p>
              </div>
            </div>
          )}

        </div>
      )}

      {/* ===== QUESTIONNAIRE MODAL ===== */}
      {showQuestionnaire && (
        <SchedulerQuestionnaire 
          advisedSubjects={advisedSubjects} 
          offerings={offerings}
          onGenerate={handleGenerate}
          onCancel={() => setShowQuestionnaire(false)}
        />
      )}
    </div>
  );
}

// =============================================
// MAIN APP ROUTER
// =============================================
function App() {
  return (
    <Router>
      <Routes>
        <Route path="/" element={<Login />} />
        <Route path="/success" element={<Success />} />
        <Route path="/kaizen" element={<Kaizen />} />
      </Routes>
    </Router>
  );
}

export default App;
